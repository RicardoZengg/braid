/* Inspector user actions: archive, stage approval, handoff and the quick follow-up bar. */
function createInspectorActions(ctx) {
  const { st, t, adapter, trajectoryId, render, emitCmd, ensureDetail, onChanged } = ctx;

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
        trajectoryId: trajectoryId || undefined,
        includeThread: true,
        archived: nextArchived,
      });
      if (res && res.ok) {
        if (!st.destroyed && st.job && st.job.id === targetJobId) {
          st.job = Object.assign({}, st.job, {
            archived_at: nextArchived ? new Date().toISOString() : null,
          });
        }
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

  async function handleApproveStage(stageKey) {
    if (!st.job || !adapter || !adapter.approveWorkflowStage || st.approving) return;
    const tr = t();
    st.approving = true;
    render();
    try {
      const res = await adapter.approveWorkflowStage({
        flowId: st.job.id,
        stageKey,
        trajectoryId: trajectoryId || undefined,
      });
      if (res && res.ok) {
        showBraidToast(tr.approvedStageToast, 'ok');
        st.detailJobId = null;
        if (typeof onChanged === 'function') onChanged();
        void ensureDetail(false);
      } else {
        showBraidToast((res && res.error) || 'Approval failed', 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || 'Approval failed', 'error');
    } finally {
      st.approving = false;
      if (!st.destroyed) render();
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
        trajectoryId: trajectoryId || undefined,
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

  function renderQuickFollowupBar(tr) {
    if (
      !st.job ||
      st.job.target === 'flow' ||
      st.job.status === 'running' ||
      !st.job.conversation_id ||
      !adapter ||
      typeof adapter.continueJob !== 'function'
    ) {
      return null;
    }
    const wrap = el('div', 'braid-followup-wrap');
    const curStamp = jobContentStamp(st.job);
    const followupStale = Boolean(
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
          saveJobDraft(st.job.id, { followupDraft: '', followupDraftStamp: '' });
        }
        render();
      });
      sBar.appendChild(clr);
      wrap.appendChild(sBar);
    }
    const bar = el('div', 'braid-followup-bar');
    const ta = el('textarea', 'braid-followup-input');
    ta.rows = 1;
    ta.placeholder = tr.quickFollowupPlaceholder;
    ta.value = st.followupDraft || '';
    const sendFollowup = async () => {
      const prompt = String(st.followupDraft || '').trim();
      if (!prompt || st.dispatchingAction) return;
      const targetJobId = st.job.id;
      st.dispatchingAction = true;
      render();
      try {
        const res = await adapter.continueJob({
          id: targetJobId,
          prompt,
          trajectoryId: trajectoryId || undefined,
        });
        if (res && res.ok) {
          saveJobDraft(targetJobId, { followupDraft: '', followupDraftStamp: '' });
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
      if (st.followupDraft.trim() && !st.followupDraftStamp) {
        st.followupDraftStamp = curStamp;
      } else if (!st.followupDraft.trim()) {
        st.followupDraftStamp = '';
      }
      if (st.job && st.job.id) {
        saveJobDraft(st.job.id, {
          followupDraft: st.followupDraft,
          followupDraftStamp: st.followupDraftStamp,
        });
      }
    });
    ta.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault?.();
        void sendFollowup();
      }
    });
    const btn = el('button', 'braid-ins-btn is-primary', tr.quickFollowupSendBtn);
    btn.type = 'button';
    btn.disabled = Boolean(st.dispatchingAction);
    btn.setAttribute('data-action', 'quick-followup');
    btn.addEventListener('click', () => void sendFollowup());
    bar.appendChild(ta);
    bar.appendChild(btn);
    wrap.appendChild(bar);
    return wrap;
  }

  return { handleArchiveToggle, handleApproveStage, triggerHandoffTo, renderQuickFollowupBar };
}
