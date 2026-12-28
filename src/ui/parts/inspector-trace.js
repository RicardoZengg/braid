/* Inspector trace tab: activity rows, burst groups and log tail. */
function createInspectorTrace(ctx) {
  const { st, render, adapter, activeTrajectoryId, onChanged } = ctx;

  function flowPhaseTone(phase) {
    if (phase === 'done') return 'is-done';
    if (phase === 'running') return 'is-running';
    if (phase === 'waiting_approval') return 'is-waiting';
    if (phase === 'failed') return 'is-error';
    if (phase === 'attention') return 'is-attention';
    if (phase === 'skipped' || phase === 'canceled') return 'is-canceled';
    return '';
  }

  function flowStageRounds(wf, stageKey) {
    let rounds = 0;
    let maxRetries = 1;
    const prefix = `${stageKey}/`;
    for (const [slot, tState] of Object.entries((wf && wf.tasks) || {})) {
      if (!slot.startsWith(prefix)) continue;
      rounds = Math.max(
        rounds,
        Number(tState && tState.round) || 0,
        Array.isArray(tState && tState.attempts) ? tState.attempts.length : 0
      );
    }
    const state = ((wf && wf.stages) || []).find((s) => s && s.key === stageKey);
    if (state && Number(state.max_retries) > 1) maxRetries = Number(state.max_retries);
    else if (state && Number(state.maxRetryRounds) > 1) maxRetries = Number(state.maxRetryRounds);
    return { rounds, maxRetries };
  }

  function approvalBlocked(stageKey) {
    const evidence = st.detail?.recovery;
    return (
      !evidence?.approval_revision ||
      !Array.isArray(evidence.blocked_stages) ||
      evidence.blocked_stages.includes(stageKey) ||
      !st.detail.workflow_approval_evidence?.approvals?.some(
        (a) => a.waiting_stage.key === stageKey
      )
    );
  }

  async function runFlowAction(action, payload, toastKey, tr) {
    if (!st.job || st.flowActionPending || ctx.recoveryBlocked('flow:' + action)) return;
    if (action === 'approve' && approvalBlocked(payload.stageKey)) return;
    const key = draftKeyForJob(st.job, activeTrajectoryId());
    const targetId = st.job.id;
    const methodName =
      action === 'approve' ? 'approveFlow' : action === 'cancel' ? 'cancelFlow' : 'rerunFlow';
    const method =
      adapter && typeof adapter[methodName] === 'function' ? adapter[methodName] : null;
    if (!method) {
      const cmd =
        action === 'approve'
          ? `braid flow approve ${targetId} ${payload.stageKey || ''}`.trim()
          : action === 'cancel'
            ? `braid flow cancel ${targetId}`
            : `braid flow rerun ${targetId} --from ${payload.fromStage || ''}`.trim();
      if (typeof ctx.emitCmd === 'function') ctx.emitCmd(cmd);
      return;
    }
    st.flowActionPending = `${action}:${payload.stageKey || payload.fromStage || ''}`;
    render({ force: true });
    try {
      const res = await method({
        flowId: targetId,
        ...payload,
        ...recoveryTarget(st.job, st.detail),
      });
      if (st.destroyed || !st.job || draftKeyForJob(st.job, activeTrajectoryId()) !== key) return;
      if (res && res.ok) {
        showBraidToast(tr[toastKey], 'ok');
        if (typeof onChanged === 'function') onChanged(targetId);
        if (typeof ctx.ensureDetail === 'function') void ctx.ensureDetail(false, false);
      } else {
        showBraidToast((res && res.error) || tr.diffReviewErrToast, 'error');
      }
    } catch (err) {
      showBraidToast((err && err.message) || tr.diffReviewErrToast, 'error');
    } finally {
      if (!st.destroyed && st.job && draftKeyForJob(st.job, activeTrajectoryId()) === key) {
        st.flowActionPending = '';
        render({ force: true });
      }
    }
  }

  function renderApprovalEvidence(key, tr) {
    const evidence = st.detail?.workflow_approval_evidence;
    const approval = evidence?.approvals?.find((item) => item.waiting_stage.key === key);
    const deps =
      approval?.dependencies ||
      (evidence?.waiting_stage?.key === key && evidence.previous_stage
        ? [evidence.previous_stage]
        : []);
    if (!deps.length) return null;
    const group = el('div', 'braid-ins-muted');
    group.setAttribute('data-approval-evidence', key);
    for (const dep of deps) {
      group.appendChild(el('div', '', tr.flowDependsTag(dep.key) + ' · ' + dep.phase));
      for (const task of dep.tasks || []) {
        const parts = [task.task_key, task.job_id, task.issue || task.status];
        if (task.verification)
          parts.push(
            task.verification.command,
            verificationBadgeText(task.verification, task.verification.freshness, tr)
          );
        if (task.summary_excerpt) parts.push(task.summary_excerpt);
        group.appendChild(el('div', '', parts.filter(Boolean).join(' · ')));
      }
      if (dep.changed_files?.length)
        group.appendChild(el('div', 'braid-mono', dep.changed_files.join(', ')));
    }
    return group;
  }

  function renderFlowPanel(tr) {
    const job = st.job;
    if (!job || job.target !== 'flow') return null;
    const detailWf =
      st.detail && st.detail.workflow && (!st.detail.job_id || st.detail.job_id === job.id)
        ? st.detail.workflow
        : null;
    const wf = detailWf || job.workflow || (st.detail && st.detail.job && st.detail.job.workflow);
    if (!wf || !Array.isArray(wf.stages) || wf.stages.length === 0) return null;
    const wfPhase = String(wf.phase || job.workflow_phase || '');
    const jobStatus = String(job.status || '');
    const waitingSet = new Set(
      Array.isArray(wf.waiting_stages) && wf.waiting_stages.length
        ? wf.waiting_stages
        : wf.waiting_stage
          ? [wf.waiting_stage]
          : wf.stages.filter((s) => s && s.phase === 'waiting_approval').map((s) => s.key)
    );
    const waitingKeys = [...waitingSet].filter(Boolean);
    const isWaitingApproval =
      waitingKeys.length > 0 ||
      wfPhase === 'waiting_approval' ||
      (jobStatus === 'attention' && job.reason === 'waiting_approval');
    const isEnded =
      !isWaitingApproval &&
      (['done', 'failed', 'attention', 'canceled'].includes(wfPhase) ||
        ['done', 'error', 'canceled', 'crashed'].includes(jobStatus));
    const canCancel =
      !isEnded &&
      (jobStatus === 'running' ||
        jobStatus === 'attention' ||
        ['running', 'waiting_approval', 'canceling_siblings'].includes(wfPhase) ||
        isWaitingApproval);
    const busy = Boolean(st.flowActionPending || ctx.recoveryBlocked());

    const panel = el('section', 'braid-flow-panel');
    panel.setAttribute('data-flow-panel', 'true');
    panel.setAttribute('data-flow-phase', wfPhase);

    const head = el('div', 'braid-flow-head');
    const headMain = el('div', 'braid-flow-head-main');
    headMain.appendChild(el('span', 'braid-flow-title', tr.flowPanelTitle));
    headMain.appendChild(
      el('span', `braid-status-chip ${flowPhaseTone(wfPhase)}`, wfPhase || 'unknown')
    );
    if (wf.execution_seq) {
      headMain.appendChild(el('span', 'braid-flow-seq braid-mono', `exec#${wf.execution_seq}`));
    }
    head.appendChild(headMain);
    const headActions = el('div', 'braid-flow-actions');
    if (canCancel) {
      const cancelBtn = el('button', 'braid-mini-btn is-danger', tr.flowCancelBtn);
      cancelBtn.type = 'button';
      cancelBtn.disabled = busy;
      cancelBtn.setAttribute('data-action', 'flow-cancel');
      cancelBtn.addEventListener('click', () => {
        if (!busy) void runFlowAction('cancel', {}, 'flowCancelToast', tr);
      });
      headActions.appendChild(cancelBtn);
    }
    head.appendChild(headActions);
    panel.appendChild(head);

    if (isWaitingApproval && waitingKeys.length > 0) {
      const waitBanner = el(
        'div',
        'braid-flow-waiting braid-ins-muted',
        tr.flowWaitingList(waitingKeys.join(', '))
      );
      waitBanner.setAttribute('data-flow-waiting', waitingKeys.join(','));
      panel.appendChild(waitBanner);
    }

    const list = el('div', 'braid-flow-list');
    for (const stage of wf.stages) {
      if (!stage || !stage.key) continue;
      const row = el('div', 'braid-flow-row');
      row.setAttribute('data-flow-stage', stage.key);
      const main = el('div', 'braid-flow-row-main');
      main.appendChild(el('span', 'braid-flow-key braid-mono', stage.key));
      main.appendChild(
        el(
          'span',
          `braid-status-chip ${flowPhaseTone(stage.phase)}`,
          String(stage.phase || 'pending')
        )
      );
      const tags = el('div', 'braid-flow-tags');
      const addTag = (text) => tags.appendChild(el('span', 'braid-pill-tag braid-flow-tag', text));
      const dependsOn = Array.isArray(stage.depends_on)
        ? stage.depends_on
        : Array.isArray(stage.dependsOn)
          ? stage.dependsOn
          : [];
      if (dependsOn.length > 0) {
        addTag(tr.flowDependsTag(dependsOn.join(', ')));
      }
      if (stage.readonly) addTag(tr.flowReadonlyTag);
      const worktrees = Array.isArray(stage.worktrees)
        ? stage.worktrees
        : stage.worktree
          ? [stage.worktree]
          : [];
      if (worktrees.length > 0) {
        addTag(tr.flowWorktreeTag(worktrees.join(',')));
      }
      if (stage.requires_approval || stage.phase === 'waiting_approval') {
        addTag(stage.phase === 'waiting_approval' ? tr.flowApprovalPendingTag : tr.flowApprovalTag);
      }
      const rounds = flowStageRounds(wf, stage.key);
      if (rounds.rounds > 1 || rounds.maxRetries > 1) {
        addTag(tr.flowRetriesLabel(rounds.rounds, rounds.maxRetries));
      }
      if (tags.children.length > 0) main.appendChild(tags);
      row.appendChild(main);

      const rowActions = el('div', 'braid-flow-row-actions');
      if (waitingSet.has(stage.key) || stage.phase === 'waiting_approval') {
        const evidence = renderApprovalEvidence(stage.key, tr);
        if (evidence) main.appendChild(evidence);
        const approveBtn = el('button', 'braid-mini-btn is-primary', tr.flowApproveBtn);
        approveBtn.type = 'button';
        approveBtn.disabled = busy || approvalBlocked(stage.key);
        if (approveBtn.disabled)
          approveBtn.title = recoveryMessage(ctx.recoveryBlocked() || 'stale_snapshot', tr);
        approveBtn.setAttribute('data-action', 'flow-approve');
        approveBtn.setAttribute('data-flow-stage', stage.key);
        approveBtn.addEventListener('click', () => {
          if (!busy) {
            void runFlowAction('approve', { stageKey: stage.key }, 'flowApproveToast', tr);
          }
        });
        rowActions.appendChild(approveBtn);
      }
      if (isEnded) {
        const rerunBtn = el('button', 'braid-mini-btn', tr.flowRerunBtn);
        rerunBtn.type = 'button';
        rerunBtn.disabled = busy;
        rerunBtn.setAttribute('data-action', 'flow-rerun');
        rerunBtn.setAttribute('data-flow-stage', stage.key);
        rerunBtn.addEventListener('click', () => {
          if (!busy) {
            void runFlowAction('rerun', { fromStage: stage.key }, 'flowRerunToast', tr);
          }
        });
        rowActions.appendChild(rerunBtn);
      }
      if (rowActions.children.length > 0) row.appendChild(rowActions);
      list.appendChild(row);
    }
    panel.appendChild(list);
    return panel;
  }

  function renderTraceTab(tr) {
    const wrap = el('div', 'braid-ins-trace');
    const flowPanel = renderFlowPanel(tr);
    if (flowPanel) wrap.appendChild(flowPanel);
    const timelineItems = resolveTimelineItems(st.detail);
    if (timelineItems.length > 0) {
      // Full normalized timeline (thinking + intermediate text + all tool calls) beats the
      // 5-activity progress.json cap.
      const liveState = {
        openKeys: st.liveOpenKeys,
        onToggle: (key, open) => {
          if (open) st.liveOpenKeys.add(key);
          else st.liveOpenKeys.delete(key);
        },
      };
      buildLiveEntries(timelineItems).forEach((entry) => {
        const item = entry.item;
        if (item.kind === 'burst') {
          wrap.appendChild(renderLiveBurstRow(item, tr, entry.key, liveState));
        } else if (item.kind === 'thinking') {
          wrap.appendChild(renderLiveTimelineEntry(entry, tr, liveState));
        } else if (item.kind === 'tool') {
          wrap.appendChild(renderLiveToolRow(item, tr, entry.key, liveState));
        } else if (item.kind === 'text') {
          wrap.appendChild(el('div', 'braid-trace-row is-step', item.text || ''));
        } else if (item.kind === 'error') {
          wrap.appendChild(el('div', 'braid-live-error', item.text || ''));
        } else {
          wrap.appendChild(renderLiveTimelineEntry(entry, tr, liveState));
        }
      });
      appendLogTail(wrap, tr);
      return wrap;
    }
    const acts =
      (st.detail && st.detail.progress && st.detail.progress.activities) ||
      (st.job && st.job.recent_activities) ||
      [];
    const entries = groupActivitiesForTimeline(acts);
    if (entries.length === 0) {
      if (!flowPanel) wrap.appendChild(el('div', 'braid-ins-muted', tr.insTraceEmpty));
    } else {
      entries.forEach((entry, idx) => {
        if (entry.kind === 'burst') {
          const open = st.expandedBursts.has(idx);
          const card = el('div', 'braid-trace-burst');
          const hdr = el('button', 'braid-trace-burst-hdr');
          hdr.type = 'button';
          hdr.appendChild(el('span', 'braid-diff-chev', open ? '▾' : '▸'));
          const text = el('div', 'braid-trace-burst-text');
          text.appendChild(el('strong', '', tr.insBurstLabel(entry.items.length)));
          text.appendChild(el('span', 'braid-ins-muted', tr.insBurstSub(entry.items.length)));
          hdr.appendChild(text);
          hdr.addEventListener('click', () => {
            if (st.expandedBursts.has(idx)) st.expandedBursts.delete(idx);
            else st.expandedBursts.add(idx);
            render();
          });
          card.appendChild(hdr);
          if (open) {
            const list = el('div', 'braid-trace-burst-list');
            for (const sub of entry.items) {
              list.appendChild(el('div', 'braid-trace-sub-row braid-mono', sub.label));
            }
            card.appendChild(list);
          }
          wrap.appendChild(card);
        } else {
          const row = el('div', `braid-trace-row is-${entry.category}`);
          row.appendChild(el('span', `braid-trace-tag is-${entry.category}`, entry.category));
          row.appendChild(el('span', 'braid-trace-lbl braid-mono', entry.label));
          wrap.appendChild(row);
        }
      });
    }
    appendLogTail(wrap, tr);
    return wrap;
  }

  function appendLogTail(wrap, tr) {
    if (st.detail && st.detail.log_tail) {
      const det = el('details', 'braid-ins-log-details');
      det.appendChild(el('summary', 'braid-ins-log-summary', tr.insLogTailTitle));
      det.appendChild(el('pre', 'braid-ins-raw braid-mono', st.detail.log_tail));
      wrap.appendChild(det);
    }
  }

  return { renderTraceTab };
}
