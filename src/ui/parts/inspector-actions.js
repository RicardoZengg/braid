/* Inspector user actions: archive, handoff and the quick follow-up bar. */
function createInspectorActions(ctx) {
  const { st, t, adapter, activeTrajectoryId, render, emitCmd, onChanged, ensureDiff } = ctx;

  function currentDraftKey() {
    return st.job ? draftKeyForJob(st.job, activeTrajectoryId()) : '';
  }

  function clearDiffReviewDraft(jobId) {
    st.diffComments = [];
    st.activeCommentKey = null;
    st.activeCommentDraft = '';
    st.diffDraftSignature = '';
    st.diffDraftBaseHead = '';
    const key = draftKeyForJob(jobId || (st.job && st.job.id), activeTrajectoryId());
    if (key) {
      saveJobDraft(key, {
        diffComments: [],
        activeCommentKey: null,
        activeCommentDraft: '',
        diffDraftSignature: '',
        diffDraftBaseHead: '',
      });
    }
  }

  function attachReviewCommentsToFollowup() {
    const tr = t();
    const prompt = composeDiffReviewPrompt(st.diffComments);
    if (!prompt) return false;
    const existing = String(st.followupDraft || '').trim();
    st.followupDraft = existing ? `${existing}\n\n${prompt}` : prompt;
    const running = isLiveRunning(st.job && st.job.status);
    st.followupDraftStamp = running ? '' : jobContentStamp(st.job);
    const key = currentDraftKey();
    if (key) {
      saveJobDraft(key, {
        followupDraft: st.followupDraft,
        followupDraftStamp: st.followupDraftStamp,
      });
    }
    st.activeTab = 'conversation';
    render();
    showBraidToast(tr.diffReviewAttachedToast, 'ok');
    return true;
  }

  async function continueWithReview() {
    const tr = t();
    if (!st.job || st.sendingReview) return;
    const prompt = composeDiffReviewPrompt(st.diffComments);
    if (!prompt) {
      openDiffView();
      return;
    }
    const targetJobId = st.job.id;
    const canDirect = Boolean(
      st.job.conversation_id &&
      adapter &&
      typeof adapter.continueJob === 'function' &&
      !isLiveRunning(st.job.status)
    );
    if (!canDirect) {
      attachReviewCommentsToFollowup();
      return;
    }
    st.sendingReview = true;
    render();
    try {
      const res = await adapter.continueJob({
        id: targetJobId,
        prompt,
        trajectoryId: activeTrajectoryId(),
      });
      if (res && res.ok) {
        clearDiffReviewDraft(targetJobId);
        showBraidToast(tr.diffReviewSentToast, 'ok');
        if (typeof onChanged === 'function') onChanged(res.job_id);
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.sendingReview = false;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  function openDiffView() {
    if (!st.job) return;
    st.activeTab = 'diff';
    if (typeof ensureDiff === 'function') void ensureDiff();
    render();
  }

  async function handleQuickRetry() {
    if (!st.job || st.dispatchingAction) return;
    const tr = t();
    const targetJobId = st.job.id;
    if (!adapter || typeof adapter.restartJob !== 'function') {
      emitCmd(`braid restart ${targetJobId}`);
      return;
    }
    st.dispatchingAction = true;
    render();
    try {
      const res = await adapter.restartJob({
        id: targetJobId,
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
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  async function handleRetryCallback(kind) {
    if (!st.job || !kind || st.retryingCallback) return;
    const tr = t();
    const targetJobId = st.job.id;
    const trajectoryId = activeTrajectoryId();
    if (!adapter || typeof adapter.retryCallback !== 'function') {
      emitCmd(`braid callback retry ${targetJobId} ${kind}`);
      return;
    }
    st.retryingCallback = kind;
    render();
    try {
      const res = await adapter.retryCallback({
        id: targetJobId,
        kind,
        trajectoryId,
      });
      if (res && res.ok) {
        const latestReceipts = Array.isArray(res.job?.callback_receipts)
          ? res.job.callback_receipts
          : Array.isArray(st.detail?.callback_receipts)
            ? st.detail.callback_receipts.map((item) =>
                item && item.kind === kind ? res.receipt || item : item
              )
            : null;
        if (!st.destroyed && st.job && st.job.id === targetJobId) {
          if (st.detail && st.detailJobId === targetJobId) {
            st.detail = {
              ...st.detail,
              callback_receipts: latestReceipts || st.detail.callback_receipts,
              ...(res.job ? { job: { ...(st.detail.job || {}), ...res.job } } : {}),
            };
            st.detailRev += 1;
          }
        }
        showBraidToast(tr.callbackRetryToast(kind), 'ok');
        if (typeof onChanged === 'function') onChanged();
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.retryingCallback = null;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  async function handleVerifyCallbackUnknown(kind, receipt) {
    const tr = t();
    const info = callbackVerificationText(st.job, receipt || { kind }, tr);
    const ok = await copyTextSafe(info);
    if (ok) showBraidToast(tr.callbackVerifyCopied, 'ok');
    else emitCmd(`braid callback retry ${st.job && st.job.id} ${kind}`);
  }

  async function handleArchiveToggle() {
    if (!st.job || !adapter || !adapter.archiveJobs || st.archiving) return;
    const tr = t();
    const targetJobId = st.job.id;
    const nextArchived = !st.job.archived_at;
    st.archiving = true;
    render();
    try {
      const res = await adapter.archiveJobs({
        ids: [targetJobId],
        trajectoryId: activeTrajectoryId(),
        includeThread: true,
        archived: nextArchived,
      });
      if (res && res.ok) {
        const threadIds =
          st.detail && Array.isArray(st.detail.thread_job_ids) ? st.detail.thread_job_ids : [];
        const affectedIds = [...new Set([targetJobId, ...threadIds].filter(Boolean))];
        if (!st.destroyed && st.job && st.job.id === targetJobId) {
          st.job = Object.assign({}, st.job, {
            archived_at: nextArchived ? new Date().toISOString() : null,
          });
        }
        patchSharedUi({
          lastArchiveAt: Date.now(),
          archivedIds: nextArchived ? affectedIds : [],
          restoredIds: nextArchived ? [] : affectedIds,
          archiveOrigin: 'workbench',
        });
        showBraidToast(nextArchived ? tr.archivedToast : tr.unarchivedToast, 'ok');
        if (typeof onChanged === 'function') onChanged();
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.archiving = false;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  async function triggerHandoffTo(targetId) {
    const tr = t();
    if (!st.job || st.dispatchingAction) return;
    if (!adapter || typeof adapter.handoffJob !== 'function') {
      emitCmd(`braid handoff ${st.job.id} --to ${targetId}`);
      return;
    }
    st.dispatchingAction = true;
    render();
    try {
      const res = await adapter.handoffJob({
        id: st.job.id,
        to: targetId,
        trajectoryId: activeTrajectoryId(),
      });
      if (res && res.ok) {
        st.showRetryMenu = false;
        st.showHandoffMenu = false;
        showBraidToast(tr.handoffSentToast(targetId), 'ok');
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
  }

  async function handleForkJob() {
    const tr = t();
    if (!st.job || st.dispatchingAction || isLiveRunning(st.job.status)) return;
    const targetJobId = st.job.id;
    const targetId = st.job.target || DEFAULT_TARGET_ID;
    if (!adapter || typeof adapter.forkJob !== 'function') {
      emitCmd(`braid fork ${targetJobId}`);
      return;
    }
    st.dispatchingAction = true;
    render();
    try {
      const res = await adapter.forkJob({
        id: targetJobId,
        to: targetId,
        trajectoryId: activeTrajectoryId(),
      });
      if (res && res.ok) {
        showBraidToast(tr.forkSentToast, 'ok');
        if (typeof onChanged === 'function') onChanged(res.job_id);
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.dispatchingAction = false;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  function renderQuickFollowupBar(tr) {
    if (!st.job) return null;
    const job = st.job;
    const hasContinue = Boolean(adapter && typeof adapter.continueJob === 'function');
    const jobRunning = isLiveRunning(st.job.status);
    // A running job still takes a draft: only the send button waits for it to settle.
    const canSend = hasContinue && !jobRunning && Boolean(st.job.conversation_id);
    const wrap = el('div', 'braid-followup-wrap');
    wrap.setAttribute('data-followup-wrap', 'true');

    // P1-06: the follow-up box always states its target agent, model, effort and permission.
    const meta = el('div', 'braid-followup-meta');
    meta.setAttribute('data-followup-meta', 'true');
    meta.appendChild(el('span', 'braid-followup-meta-label', tr.followupContextLabel));
    const pills = el('div', 'braid-followup-pills');
    const addMetaPill = (label, value, attr) => {
      if (!value) return;
      const pill = el('span', 'braid-pill braid-followup-pill');
      pill.setAttribute(attr, String(value));
      pill.append(
        el('span', 'braid-followup-pill-key', label),
        el('span', 'braid-followup-pill-val', String(value))
      );
      pills.appendChild(pill);
    };
    const targetId = job.target || DEFAULT_TARGET_ID;
    addMetaPill(tr.followupTarget, targetId, 'data-followup-target');
    addMetaPill(tr.followupModel, job.model || tr.inheritLabel || 'default', 'data-followup-model');
    addMetaPill(
      tr.followupEffort,
      job.effort ? formatEffortLabel(job.effort) : tr.effortDefaultChip,
      'data-followup-effort'
    );
    addMetaPill(tr.followupPermission, permissionModeLabel(job, tr), 'data-followup-permission');
    meta.appendChild(pills);
    wrap.appendChild(meta);

    if (!jobRunning && !canSend) {
      if (hasContinue) {
        wrap.appendChild(
          el('div', 'braid-followup-unavailable braid-ins-muted', tr.followupUnavailable)
        );
      }
      return wrap;
    }
    if (!hasContinue) return wrap;

    const curStamp = jobContentStamp(st.job);
    const followupStale = Boolean(
      !jobRunning &&
      String(st.followupDraft || '').trim() &&
      st.followupDraftStamp &&
      curStamp &&
      st.followupDraftStamp !== curStamp
    );
    if (followupStale) {
      const sBar = el('div', 'braid-followup-stale');
      sBar.setAttribute('data-followup-draft-stale', 'true');
      sBar.appendChild(el('span', '', tr.followupDraftStaleNotice));
      const clr = el('button', 'braid-mini-btn', tr.diffClearCommentsBtn);
      clr.type = 'button';
      clr.addEventListener('click', () => {
        st.followupDraft = '';
        st.followupDraftStamp = '';
        if (st.job && st.job.id) {
          const key = currentDraftKey();
          if (key) saveJobDraft(key, { followupDraft: '', followupDraftStamp: '' });
        }
        render();
      });
      sBar.appendChild(clr);
      wrap.appendChild(sBar);
    }
    const bar = el('div', 'braid-followup-bar');
    const ta = el('textarea', 'braid-followup-input');
    ta.rows = 1;
    ta.placeholder = jobRunning ? tr.quickFollowupDraftOnly : tr.quickFollowupPlaceholder;
    ta.value = st.followupDraft || '';
    const sendFollowup = async () => {
      const prompt = String(st.followupDraft || '').trim();
      if (!canSend || !prompt || st.dispatchingAction) return;
      const targetJobId = st.job.id;
      st.dispatchingAction = true;
      render();
      try {
        const res = await adapter.continueJob({
          id: targetJobId,
          prompt,
          trajectoryId: activeTrajectoryId(),
        });
        if (res && res.ok) {
          const targetKey = draftKeyForJob(targetJobId, activeTrajectoryId());
          if (targetKey) saveJobDraft(targetKey, { followupDraft: '', followupDraftStamp: '' });
          if (!st.destroyed && st.job && st.job.id === targetJobId) {
            st.followupDraft = '';
            st.followupDraftStamp = '';
          }
          showBraidToast(tr.quickFollowupSentToast, 'ok');
          if (typeof onChanged === 'function') onChanged(res.job_id);
        } else {
          showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
        }
      } catch (err) {
        showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
      } finally {
        st.dispatchingAction = false;
        if (!st.destroyed && st.job && st.job.id === targetJobId) render();
      }
    };
    ta.addEventListener('input', (ev) => {
      st.followupDraft = (ev && ev.target && ev.target.value) || '';
      const typed = Boolean(st.followupDraft.trim());
      // A draft written mid-run belongs to no settled snapshot, so it never reads as stale.
      if (jobRunning || !typed) st.followupDraftStamp = '';
      else if (!st.followupDraftStamp) st.followupDraftStamp = curStamp;
      if (st.job && st.job.id) {
        const key = currentDraftKey();
        if (key)
          saveJobDraft(key, {
            followupDraft: st.followupDraft,
            followupDraftStamp: st.followupDraftStamp,
          });
      }
    });
    ta.addEventListener('keydown', (ev) => {
      if (!canSend) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault?.();
        void sendFollowup();
      }
    });
    const btn = el('button', 'braid-ins-btn is-primary', tr.quickFollowupSendBtn);
    btn.type = 'button';
    btn.disabled = !canSend || Boolean(st.dispatchingAction);
    btn.setAttribute('data-action', 'quick-followup');
    btn.addEventListener('click', () => void sendFollowup());
    bar.appendChild(ta);
    if (st.diffComments.length > 0) {
      const attachBtn = el('button', 'braid-ins-btn', tr.diffReviewToFollowupBtn);
      attachBtn.type = 'button';
      attachBtn.setAttribute('data-action', 'attach-review-comments');
      attachBtn.title = tr.diffReviewHint;
      attachBtn.addEventListener('click', () => attachReviewCommentsToFollowup());
      bar.appendChild(attachBtn);
    }
    bar.appendChild(btn);
    wrap.appendChild(bar);
    return wrap;
  }

  async function copyHandoffSummary() {
    if (!st.job || st.copyingHandoff) return;
    const tr = t();
    if (!adapter || typeof adapter.handoffSummary !== 'function') {
      showBraidToast(tr.handoffSummaryFailedToast || tr.diffReviewErrToast, 'error');
      return;
    }
    const targetJobId = st.job.id;
    st.copyingHandoff = true;
    render();
    try {
      const res = await adapter.handoffSummary(targetJobId, {
        trajectoryId: activeTrajectoryId(),
      });
      const summary = res && res.ok && typeof res.summary === 'string' ? res.summary : '';
      if (!summary) {
        showBraidToast((res && res.error) || tr.handoffSummaryFailedToast, 'error');
        return;
      }
      const ok = await copyTextSafe(summary);
      if (ok) showBraidToast(tr.handoffSummaryCopiedToast, 'ok');
      else showBraidToast(tr.handoffSummaryFailedToast, 'error');
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      st.copyingHandoff = false;
      if (!st.destroyed && st.job && st.job.id === targetJobId) render();
    }
  }

  return {
    handleArchiveToggle,
    triggerHandoffTo,
    handleForkJob,
    handleQuickRetry,
    handleRetryCallback,
    handleVerifyCallbackUnknown,
    openDiffView,
    attachReviewCommentsToFollowup,
    continueWithReview,
    renderQuickFollowupBar,
    copyHandoffSummary,
  };
}
