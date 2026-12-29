/* 预览仅在当前选中项内有效；跨重载只恢复查询键，绝不恢复写请求。 */
function createInspectorSteer(ctx) {
  const { st, adapter, activeTrajectoryId } = ctx;
  let draftKey, review, operation, receipt, reason, timer, reading, paint;
  let edits = 0;
  let submission;
  const available = ['previewSteer', 'steerJob', 'readSteerReceipt'].every(
    (name) => typeof adapter?.[name] === 'function'
  );
  const settled = () => ['injected', 'continued', 'stopped'].includes(receipt?.progress);
  const pending = () => Boolean(operation && !settled());
  const followupBlocked = () =>
    Boolean(operation && receipt?.progress !== 'injected' && !receipt?.can_retry);
  const current = (key) =>
    !st.destroyed &&
    st.job &&
    draftKey === key &&
    draftKeyForJob(st.job, activeTrajectoryId()) === key;
  function selection() {
    const job = st.job;
    const host = adapter?.getInitialState?.();
    return JSON.stringify([
      draftKey,
      job.execution_id,
      job.workspace_root,
      job.target,
      job.model,
      job.effort,
      job.readonly,
      job.permissions,
      job.conversation_id,
      job.status,
      host?.sessionId,
      host?.workspaceLabel,
      adapter?.steerScope?.(),
    ]);
  }
  const waitingApproval = () =>
    st.job?.workflow_phase === 'waiting_approval' || st.job?.reason === 'waiting_approval';
  function blocked() {
    const job = st.job;
    const unavailable = ctx.recoveryBlocked('steer');
    if (unavailable) return unavailable;
    if (waitingApproval()) return 'waiting_approval';
    if (job.target === 'flow' || job.flow_id || job.workflow) return 'flow_managed';
    if (!available || !job.execution_id || !activeTrajectoryId() || !globalThis.crypto?.randomUUID)
      return 'unavailable';
    if (['missing_session', 'resume_unsupported'].includes(job.steer_capability))
      return job.steer_capability;
    if (job.cancel_requested_at) return 'cancel_pending';
    if (job.worker_state === 'reused') return 'pid_reused';
    if (job.worker_state && job.worker_state !== 'matched') return 'worker_unverified';
    return '';
  }
  function pause() {
    clearTimeout(timer);
    timer = null;
  }
  function schedule() {
    pause();
    if (pending() && ctx.isDocVisible() && !reason && receipt?.progress !== 'unknown')
      timer = setTimeout(check, 1500);
  }
  function matches(p, row) {
    return (
      row?.job_id === p.id &&
      row.trajectory_id === p.trajectoryId &&
      row.execution_id === p.executionId
    );
  }
  function accept(p, result) {
    if (operation !== p || !current(draftKey) || settled()) return false;
    const row = result?.receipt;
    if (!matches(p, row) || row.operation_id !== p.operationId) return false;
    if (receipt && Date.parse(row.updated_at) < Date.parse(receipt.updated_at)) {
      schedule();
      return true;
    }
    const draft = submission?.edits === edits ? submission.draft : null;
    if (draft && st.followupDraft === draft && ['continued', 'injected'].includes(row.progress)) {
      st.followupDraft = st.followupDraftStamp = '';
      saveJobDraft(draftKey, { followupDraft: '', followupDraftStamp: '' }, true);
      const input = ctx.root.querySelector('.braid-followup-input');
      if (input?.value === draft) input.value = '';
    }
    reason = '';
    receipt = row;
    if (settled()) submission = null;
    schedule();
    paint?.();
    if (row.progress === 'continued' && ctx.isDocVisible()) ctx.onChanged?.();
    return true;
  }
  async function check() {
    if (!pending() || reading || !ctx.isDocVisible() || !available) return;
    pause();
    const p = operation;
    reading = true;
    let result;
    try {
      result = await adapter.readSteerReceipt(p);
    } catch {
      /* 未查到不等于未执行。 */
    }
    if (operation !== p || !current(draftKey)) return;
    reading = false;
    if (!settled() && !accept(p, result)) {
      reason = result?.reason || 'unknown';
      paint?.();
    }
  }
  function reset(key, saved) {
    pause();
    draftKey = key;
    paint = review = receipt = operation = submission = null;
    reading = false;
    reason = '';
    const p = saved?.steerKey;
    if (
      p &&
      st.job &&
      matches(p, {
        job_id: st.job.id,
        trajectory_id: activeTrajectoryId(),
        execution_id: st.job.execution_id,
      })
    ) {
      operation = { ...p };
      if (!available) reason = 'unavailable';
      else void check();
    }
  }
  function edit() {
    edits++;
    review = null;
    if (!operation) reason = '';
    paint?.();
  }
  async function preview() {
    if (review || operation || blocked() || st.dispatchingAction || !isLiveRunning(st.job.status))
      return;
    const prompt = st.followupDraft.trim();
    if (!prompt) return;
    const p = {
      id: st.job.id,
      trajectoryId: activeTrajectoryId(),
      executionId: st.job.execution_id,
      operationId: globalThis.crypto.randomUUID(),
    };
    const ticket = { p, selection: selection(), draft: st.followupDraft };
    review = ticket;
    reason = '';
    paint();
    let result;
    try {
      result = await adapter.previewSteer({ ...p, prompt });
    } catch {
      /* 旧宿主或断线 */
    }
    if (review !== ticket || !current(draftKey)) return;
    if (ticket.selection !== selection() || blocked() || ticket.draft !== st.followupDraft) {
      reason = 'stale_snapshot';
    } else if (!result?.ok || !matches(p, result) || !result.preview_id) {
      reason = result?.reason || 'unavailable';
    } else if (
      (result.method === 'cancel_continue' && result.interrupts && result.worker_id) ||
      (result.method === 'native' && result.interrupts === false)
    ) {
      ticket.plan = result;
    } else reason = 'stale_snapshot';
    if (!ticket.plan) review = null;
    paint?.();
  }
  async function confirm(ticket) {
    if (!ticket?.plan || review !== ticket || operation || !current(draftKey)) return;
    review = null;
    if (
      blocked() ||
      st.dispatchingAction ||
      ticket.selection !== selection() ||
      ticket.draft !== st.followupDraft
    ) {
      reason = 'stale_snapshot';
      paint();
      return;
    }
    const { p, plan, draft } = ticket;
    submission = { draft, edits };
    operation = p;
    saveJobDraft(draftKey, { steerKey: p, followupDraft: draft }, true);
    paint();
    schedule();
    let result;
    try {
      result = await adapter.steerJob({
        ...p,
        prompt: draft.trim(),
        previewId: plan.preview_id,
        confirmedWorkerId: plan.interrupts ? plan.worker_id : undefined,
      });
    } catch {
      /* 超时只查原回执。 */
    }
    if (operation !== p || !current(draftKey) || settled()) return;
    if (ticket.selection !== selection() || ctx.detailBlocked()) return check();
    if (accept(p, result)) return;
    if (
      !receipt &&
      result?.ok === false &&
      result.reason &&
      !result.receipt &&
      !['receipt_not_found', 'operation_unverified', 'state_unavailable'].includes(result.reason)
    ) {
      pause();
      operation = null;
      reading = false;
      reason = result.reason;
      saveJobDraft(draftKey, { steerKey: null }, true);
      paint?.();
    } else void check();
  }
  function mount(wrap, bar, input, tr, send) {
    const key = draftKey;
    const panel = el('div', 'braid-followup-meta');
    panel.setAttribute('role', 'status');
    panel.style.overflowWrap = 'anywhere';
    wrap.appendChild(panel);
    const button = (name, label, click) => {
      const btn = el('button', 'braid-mini-btn', label);
      btn.type = 'button';
      btn.setAttribute('data-action', 'steer-' + name);
      btn.addEventListener('click', () => {
        if (current(key)) click();
      });
      return btn;
    };
    const go = button('preview', tr.steerPreview, preview);
    const live = isLiveRunning(st.job.status) || waitingApproval();
    if (live) {
      bar.appendChild(go);
      if (available) input.placeholder = tr.steerPlaceholder;
    }
    let last;
    paint = () => {
      if (!current(key)) return;
      if (send)
        send.disabled =
          followupBlocked() ||
          Boolean(ctx.recoveryBlocked('continue')) ||
          Boolean(st.dispatchingAction) ||
          !st.job.conversation_id ||
          !adapter?.continueJob;
      const job = st.job;
      const issue = blocked();
      if (
        review &&
        (issue || review.selection !== selection() || review.draft !== st.followupDraft)
      ) {
        review = null;
        reason = 'stale_snapshot';
      }
      const ticket = review;
      const plan = ticket?.plan;
      const text = (value) => panel.appendChild(el('span', 'braid-ins-muted', value));
      const explain = (code) => text(tr.steerReason(code));
      go.disabled = Boolean(
        issue || operation || review || st.dispatchingAction || !st.followupDraft.trim()
      );
      // 相同快照不重建确认按钮，保留键盘焦点。
      const stamp = JSON.stringify([
        issue,
        reason,
        ticket?.p,
        plan,
        operation,
        receipt,
        job.workspace_root,
        job.steer_capability,
      ]);
      if (last === stamp) return;
      last = stamp;
      panel.textContent = '';
      panel.className = 'braid-followup-meta';
      if (live || operation)
        text(
          tr.steerSource(
            job.id,
            job.workspace_root || plan?.workspace || activeTrajectoryId(),
            job.root_caller?.session_id || job.caller_session_id || '—',
            job.execution_seq || 1
          )
        );
      if (operation) {
        const p = operation;
        const row = receipt;
        text(tr.steerProgress(reason ? 'unknown' : row?.progress || 'pending'));
        if (row?.method) text(tr.steerMethod(row.method));
        if (row?.updated_at) text(row.updated_at);
        if (reason || row?.reason) explain(reason || row.reason);
        if (pending() && available) panel.appendChild(button('check', tr.steerCheck, check));
        if (live && row?.progress === 'stopped' && row.can_retry === true)
          panel.appendChild(
            button('retry', tr.steerPreview, () => {
              if (operation !== p) return;
              operation = receipt = null;
              saveJobDraft(key, { steerKey: null }, true);
              edit();
              void preview();
            })
          );
        if (row?.progress === 'continued' && row.continued_job_id)
          panel.appendChild(
            button('successor', tr.steerOpen(row.continued_job_id), () => {
              if (operation === p)
                ctx.onSelectJobId?.(row.continued_job_id, {
                  id: row.continued_job_id,
                  _trajectory_id: p.trajectoryId,
                  steerSuccessor: true,
                });
            })
          );
        return;
      }
      if (!live) return;
      if (issue || reason) {
        explain(issue || reason);
        panel.appendChild(
          button('refresh', tr.wbRetry, () => {
            edit();
            ctx.retryDetail();
          })
        );
      } else if (plan) {
        panel.className = 'braid-followup-stale';
        text(plan.interrupts ? tr.steerInterrupt : tr.steerNative);
        panel.append(
          button('dismiss', tr.steerDismiss, edit),
          button('confirm', plan.interrupts ? tr.steerConfirm : tr.steerInject, () =>
            confirm(ticket)
          )
        );
      } else if (ticket) text(tr.steerChecking);
      else if (job.steer_capability)
        text(job.steer_capability === 'native' ? tr.steerInject : tr.steerResume);
    };
    paint();
  }
  return {
    reset,
    pause,
    check,
    preview,
    edit,
    mount,
    followupBlocked,
    hasOperation: () => Boolean(operation),
    waitingApproval,
    refresh: () => paint?.(),
  };
}
