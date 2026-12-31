/* 恢复入口只定位证据。派发、纠偏、审批和补投仍由各自的操作面板负责。 */
Object.assign(I18N.zh, {
  recoveryTitle: '恢复中心',
  recoveryReason: (key) =>
    ({
      worker: '进程身份待核对',
      launch: '启动失败',
      routing: '限流或无候选',
      execution: '执行异常',
      verification: '验证需复查',
      delivery: '报告未确认送达',
      approval: 'Flow 待审',
      worktree: 'Worktree 待交付核对',
    })[key] || key,
  recoveryGuide: (key) =>
    ({
      worker: '复查原 worker 和后代。PID 已复用表示原进程已退出，不要等待或终止新进程。',
      launch: '核对启动原因、原始配置和产物。确认原执行及后代均已退出后，才能重启。',
      routing: '以当前生效策略试运行，核对预算、冷却和排除理由。不会派发任务。',
      execution:
        '核对最近有效活动、日志和改动。运行中可继续等待或预览纠偏；结束后可按会话资格续问。',
      verification: '查看命令、退出码和验证时间。工作区变化后，旧结果不代表当前验证通过。',
      delivery: '按通道核对本轮回执。结果未知时请先向接收方确认，不要重跑任务。',
      approval: '在执行脉络中逐阶段查看全部实际依赖，再决定是否审批。',
      worktree: '任务结束时记录了改动。请预检当前分支与未提交文件；不会合并或清理。',
    })[key] || key,
  recoveryState: (status, result, verify, delivery) =>
    `执行：${status} · 结果：${result ? '已生成' : '未见'} · 验证：${verify} · 投递：${delivery}`,
  recoveryCheck: '复查证据',
  recoveryReconcile: '核实退出并更新状态（不发信号）',
  recoveryUnknown: '待核验',
  recoveryNone: '无记录',
  recoveryStale: '原执行或访问权限已变化，请刷新后重新定位。',
  recoverySpec: '原始配置',
  recoveryChildren: '后代执行',
  recoveryObserved: '证据时间',
  recoveryPreview: '路由试运行',
  recoveryRetry: '可手动补投',
  recoveryReadOnly: '仅复查',
  recoveryMissingSpec: '原始配置缺失或不匹配，不能重启。',
  batchResultAction: (operation, archived) =>
    operation === 'delete' ? '删除' : archived ? '归档' : '恢复',
  batchResultWorkspace: '工作区',
  batchResultNext: (next) =>
    ({ none: '无需操作', retry: '可重试', recheck: '可复查', review: '需查看' })[next] || next,
  batchResultTitle: '批量操作结果',
  batchResultSummary: (success, skipped, failed, pending) =>
    `成功 ${success} · 跳过 ${skipped} · 失败 ${failed} · 待核验 ${pending}`,
  batchResultSuccess: '成功',
  batchResultSkipped: '跳过',
  batchResultFailed: '失败',
  batchResultPending: '待核验',
  batchResultRetry: '重试失败项',
  batchResultRecheck: '复查待核验项',
  batchResultClose: '关闭结果',
  batchResultReason: (reason) => reason || '未提供原因',
});
Object.assign(I18N.en, {
  recoveryTitle: 'Recovery center',
  recoveryReason: (key) =>
    ({
      worker: 'Check worker identity',
      launch: 'Launch failed',
      routing: 'Rate limit or no candidate',
      execution: 'Execution issue',
      verification: 'Review verification',
      delivery: 'Delivery unconfirmed',
      approval: 'Flow approval',
      worktree: 'Review worktree delivery',
    })[key] || key,
  recoveryGuide: (key) =>
    ({
      worker:
        'Check the original worker and descendants. A reused PID means the original process exited. Do not wait for or signal the new process.',
      launch:
        'Check the launch error, specification and artifacts. Restart only after the worker and descendants have exited.',
      routing:
        'Preview the active policy to check budget, cooldowns and exclusions. No job will be dispatched.',
      execution:
        'Check recent progress, logs and changes. Wait or preview steering while running; resume an eligible session after exit.',
      verification:
        'Review the command, exit code and verification time. An earlier pass does not verify a changed workspace.',
      delivery:
        'Check each receipt for this execution. Confirm unknown outcomes with the receiver instead of rerunning the task.',
      approval: 'Review all actual dependencies of each waiting stage in Trace before approving.',
      worktree:
        'Changes were recorded at completion. Check the current branch and uncommitted files. No merge or cleanup is performed.',
    })[key] || key,
  recoveryState: (status, result, verify, delivery) =>
    `Execution: ${status} · Result: ${result ? 'generated' : 'not found'} · Verification: ${verify} · Delivery: ${delivery}`,
  recoveryCheck: 'Recheck evidence',
  recoveryReconcile: 'Verify exit and update status without signaling',
  recoveryUnknown: 'Unverified',
  recoveryNone: 'No record',
  recoveryStale: 'Execution or access changed. Refresh and locate the original task again.',
  recoverySpec: 'Original spec',
  recoveryChildren: 'Descendants',
  recoveryObserved: 'Evidence as of',
  recoveryPreview: 'Preview routing',
  recoveryRetry: 'Manual retry available',
  recoveryReadOnly: 'Review only',
  recoveryMissingSpec: 'The original spec is missing or mismatched. Restart is unavailable.',
  batchResultAction: (operation, archived) =>
    operation === 'delete' ? 'Delete' : archived ? 'Archive' : 'Restore',
  batchResultWorkspace: 'Workspace',
  batchResultNext: (next) =>
    ({
      none: 'No action',
      retry: 'Retry available',
      recheck: 'Recheck available',
      review: 'Review',
    })[next] || next,
  batchResultTitle: 'Batch operation result',
  batchResultSummary: (success, skipped, failed, pending) =>
    `Success ${success} · Skipped ${skipped} · Failed ${failed} · Unverified ${pending}`,
  batchResultSuccess: 'Success',
  batchResultSkipped: 'Skipped',
  batchResultFailed: 'Failed',
  batchResultPending: 'Unverified',
  batchResultRetry: 'Retry failed items',
  batchResultRecheck: 'Recheck unverified items',
  batchResultClose: 'Close result',
  batchResultReason: (reason) => reason || 'No reason provided',
});

function recoveryTarget(job, detail) {
  const trajectoryId = job?._trajectory_id || job?.trajectory_id;
  return {
    ...(trajectoryId && { trajectoryId }),
    ...(job?.execution_id && { executionId: job.execution_id }),
    ...(job?.recovery && { recoveryRevision: job.recovery.revision }),
    ...(detail?.recovery?.approval_revision && {
      approvalRevision: detail.recovery.approval_revision,
    }),
  };
}

function matchesRecoveryDetail(job, detail) {
  if (!job || !detail?.job) return false;
  return (
    detail.job.id === job.id &&
    detail.job.execution_id === job.execution_id &&
    detail.job.trajectory_id === job.trajectory_id &&
    detail.job.recovery?.revision === job.recovery?.revision
  );
}

function recoveryBlock(job, detail, action, stale) {
  if (stale || !job || job._ambiguous || detail?.ok === false) return 'stale_snapshot';
  const summary = job?.recovery;
  // A card (even one with no warnings) cannot prove a launch spec is still valid.
  if (
    action === 'restart' &&
    (!summary ||
      !detail?.recovery?.actions ||
      (job._trajectory_id && job._trajectory_id !== job.trajectory_id))
  )
    return 'stale_snapshot';
  if (!summary) return null;
  const allowReconcileDelete = action === 'delete' && job.status !== 'running';
  if (summary.blocked && !(allowReconcileDelete && summary.blocked === 'worker_unverified'))
    return summary.blocked;
  if (!job.execution_id || !job.trajectory_id || !summary.revision) return 'stale_snapshot';
  if (action === 'cancel' && job.worker_state === 'reused') return 'pid_reused';
  if (action === 'cancel' && job.worker_state !== 'matched') return 'worker_unverified';
  if (action === 'cancel' && job.cancel_requested_at) return 'cancel_pending';
  // Delete/archive never rely on detail.recovery.actions; backend validates state & OS liveness.
  if (!detail && (!summary.reasons?.length || action === 'delete' || action === 'archive'))
    return null;
  if (!detail?.recovery || !detail.recovery.actions || !matchesRecoveryDetail(job, detail))
    return 'stale_snapshot';
  const detailBlocked =
    allowReconcileDelete && detail.recovery.blocked === 'worker_unverified'
      ? null
      : detail.recovery.blocked;
  return detailBlocked || detail.recovery.actions?.[action] || null;
}

function recoveryMessage(code, tr) {
  if (code === 'missing_spec') return tr.recoveryMissingSpec;
  if (code === 'delivery') return tr.recoveryGuide(code);
  if (code === 'routing') return tr.recoveryGuide(code);
  if (code === 'stale_snapshot') return tr.recoveryStale;
  return tr.steerReason(code);
}

function recoveryStateText(job, tr) {
  const { verification, delivery } = job.recovery;
  const verify =
    {
      current: tr.verifyPassedBadge,
      failed: tr.verifyFailedBadge,
      stale: tr.verifyStaleBadge,
      none: tr.recoveryNone,
    }[verification] || tr.recoveryUnknown;
  return tr.recoveryState(
    formatStatusWord(job.status, tr),
    job.has_result,
    verify,
    delivery === 'none' ? tr.recoveryNone : callbackLabel(delivery, tr)
  );
}

function recoveryLinks(job, tr, select) {
  if (!job?.recovery?.reasons.length) return null;
  const row = el('div', 'braid-recovery-links');
  for (const key of job.recovery.reasons) {
    const btn = el('button', 'braid-mini-btn', tr.recoveryReason(key));
    btn.type = 'button';
    btn.setAttribute('data-recovery-reason', key);
    btn.title = recoveryStateText(job, tr) + ' · ' + tr.recoveryGuide(key);
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      select(key);
    });
    row.appendChild(btn);
  }
  return row;
}

function renderRecoveryCenter(ctx, tr) {
  const { st, adapter, render, root } = ctx;
  const job = st.job;
  const d = st.detail;
  const evidence = d?.recovery;
  const current = matchesRecoveryDetail(job, d);
  const source = current && d?.job?.recovery ? d.job : job;
  if (!source.recovery?.reasons.length) return null;
  const reasons = source.recovery.reasons;
  const key = reasons.includes(st.recoveryReason) ? st.recoveryReason : reasons[0];
  const box = el('section', 'braid-rec-banner is-attention braid-recovery-center');
  box.setAttribute('data-recovery-center', key);
  const line = (text) => box.appendChild(el('div', 'braid-rec-msg', text));
  const links = recoveryLinks(source, tr, (reason) => {
    st.recoveryReason = reason;
    st.recoveryPreview = null;
    render({ force: true });
  });
  links.querySelector?.(`[data-recovery-reason="${key}"]`)?.setAttribute('aria-pressed', 'true');
  box.append(el('strong', 'braid-rec-title', tr.recoveryTitle), links);
  line(recoveryStateText(source, tr));
  line(tr.recoveryGuide(key));
  const checked = evidence?.checked_at || job.worker_check?.checked_at || source.recovery.latest_at;
  if (checked) line(`${tr.recoveryObserved}: ${checked}`);
  const acts = el('div', 'braid-rec-actions');
  const action = (label, fn, disabled = false) => {
    const btn = el('button', 'braid-mini-btn', label);
    btn.type = 'button';
    btn.disabled = disabled;
    btn.addEventListener('click', () => {
      if (st.destroyed || btn.disabled || !root.contains(btn)) return;
      if (
        st.job?.id === job.id &&
        st.job.execution_id === job.execution_id &&
        ctx.activeTrajectoryId() === job.trajectory_id
      )
        fn();
    });
    acts.appendChild(btn);
  };
  action(tr.recoveryCheck, () => {
    st.recoveryPreview = null;
    ctx.retryDetail();
  });
  if (!current || !evidence || ctx.detailBlocked()) {
    if (!st.detailLoading) line(tr.recoveryStale);
    box.appendChild(acts);
    return box;
  }
  const reason = ctx.recoveryBlocked();
  if (key === 'worker' && evidence.can_reconcile && adapter?.cancelJob) {
    action(
      tr.recoveryReconcile,
      async () => {
        if (st.canceling || ctx.detailBlocked() || !matchesRecoveryDetail(st.job, st.detail))
          return;
        const epoch = st.selectionEpoch;
        st.canceling = true;
        render({ force: true });
        try {
          const res = await adapter.cancelJob(job.id, {
            ...recoveryTarget(job, d),
            reconcileOnly: true,
          });
          if (!res?.ok) throw new Error(res?.error || tr.recoveryStale);
          ctx.onChanged?.();
        } catch (err) {
          showBraidToast(err.message || tr.recoveryStale, 'error');
        } finally {
          if (!st.destroyed && epoch === st.selectionEpoch) {
            st.canceling = false;
            ctx.retryDetail();
          }
        }
      },
      st.canceling
    );
  }
  const actionBlock =
    key === 'launch'
      ? ctx.recoveryBlocked('restart')
      : key === 'execution' && !isLiveRunning(job.status)
        ? ctx.recoveryBlocked('continue')
        : null;
  if (actionBlock && !reason && actionBlock !== 'missing_spec')
    line(recoveryMessage(actionBlock, tr));
  if (reason) line(recoveryMessage(reason, tr));
  if (job.workspace_root)
    line(
      [job.workspace_root, job.id, job.execution_seq && `exec#${job.execution_seq}`]
        .filter(Boolean)
        .join(' · ')
    );
  if (key === 'worker' || key === 'launch') {
    const w = source.worker_check;
    line(
      [
        job.reason,
        `PID ${evidence.worker_pid ?? '—'}`,
        evidence.worker_born,
        job.worker_started_at,
        job.execution_started_at,
        w?.state,
        w?.reason,
        w?.checked_at,
        evidence.tree_cleanup?.reason,
      ]
        .filter(Boolean)
        .join(' · ')
    );
    line(
      `${tr.recoverySpec}: ${evidence.spec_available ? '✓' : '—'} · ${tr.recoveryChildren}: ${evidence.descendants?.map((c) => `${c.id} (${c.status}${c.cleanup === false ? ' · ?' : ''})`).join(', ') || '—'}`
    );
    if (key === 'launch' && !evidence.spec_available) line(tr.recoveryMissingSpec);
  }
  if (key === 'execution')
    line(
      [job.reason, job.last_progress_at, job.active_tool?.summary, job.stuck_notice?.tool]
        .filter(Boolean)
        .join(' · ')
    );
  if (key === 'verification' && d.verification)
    line(
      [
        d.verification.command,
        `exit ${d.verification.exit_code ?? '—'}`,
        d.verification.verified_at,
      ]
        .filter(Boolean)
        .join(' · ')
    );
  if (key === 'approval')
    for (const a of d.workflow_approval_evidence?.approvals || [])
      line(
        `${a.waiting_stage.title} (${a.waiting_stage.key}) ← ${a.dependencies.map((dep) => dep.key).join(', ') || '—'}`
      );
  if (key === 'delivery') {
    const report = d.report_reinject;
    if (report?.status === 'unknown') line(tr.callbackUnknownVerifyNotice);
    if (report)
      line(
        [
          'DSH',
          reinjectStatusLabel(report, tr),
          report.delivered_at || report.updated_at,
          tr.recoveryReadOnly,
        ].join(' · ')
      );
    for (const r of d.callback_receipts || []) {
      const status = callbackChannelStatus(r);
      line(
        [
          callbackKindLabel(r.kind, tr),
          callbackLabel(status, tr),
          r.at,
          r.attempts && tr.callbackAttempts(r.attempts),
          status === 'failed' &&
          !reason &&
          adapter?.retryCallback &&
          evidence.retryable_channels?.includes(r.kind)
            ? tr.recoveryRetry
            : tr.recoveryReadOnly,
        ]
          .filter(Boolean)
          .join(' · ')
      );
      if (status === 'unknown') line(tr.callbackUnknownVerifyNotice);
    }
    action(tr.callbackDetailsToggle, () => {
      st.asideOpen = true;
      render({ force: true });
    });
  }
  if (key === 'worktree') {
    line([job.worktree_branch, job.worktree_path].filter(Boolean).join(' · '));
    if (d.workspace_delta?.length) line(d.workspace_delta.join(', '));
  }
  if (key === 'routing' || key === 'worktree') {
    const route = key === 'routing';
    const method = route ? adapter?.previewRouting : adapter?.preflightWorktree;
    const preview = st.recoveryPreview;
    if (route && d.prompt_truncated && !d.full)
      action(tr.recoverySpec, () => void ctx.ensureDetail(true, false), st.fullLoading);
    action(
      route ? tr.recoveryPreview : tr.wtPreflightBtn,
      async () => {
        if (
          ctx.detailBlocked() ||
          st.detail !== d ||
          st.recoveryPreview?.loading ||
          st.job.recovery?.revision !== job.recovery.revision
        )
          return;
        const request = { key, loading: true };
        st.recoveryPreview = request;
        render({ force: true });
        try {
          const res = await method(
            route
              ? {
                  trajectoryId: job.trajectory_id,
                  source: 'effective',
                  scenario: 'default',
                  prompt: d.prompt,
                  requireReadonly: job.readonly,
                  requireWorktree: Boolean(job.worktree_path),
                  effort: job.effort,
                }
              : { trajectoryId: job.trajectory_id, path: job.worktree_path }
          );
          if (!res?.ok) throw new Error();
          request.text = route
            ? [
                res.summary,
                `${tr.rtPreviewBudget}: ${res.remaining_budget ?? '—'}`,
                `${tr.rtPreviewOrder}: ${res.attempt_order?.join(' → ') || '—'}`,
                ...(res.exclusions || []).map((ex) =>
                  [
                    ex.target,
                    ex.reasons?.join(', '),
                    ex.cooled_until && new Date(ex.cooled_until).toISOString(),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                ),
              ].join('\n')
            : [
                res.branch,
                res.status,
                res.summary,
                ...(res.dirty_files || []),
                ...(res.conflicts || []),
              ]
                .filter(Boolean)
                .join('\n');
        } catch {
          request.text = route ? tr.rtPreviewFailed : tr.wtPreflightError;
        }
        if (st.destroyed || st.recoveryPreview !== request) return;
        request.loading = false;
        render({ force: true });
      },
      !method || preview?.loading || (route && (!d.prompt || d.prompt_truncated))
    );
    if (preview?.key === key && preview.text)
      box.appendChild(el('pre', 'braid-ins-raw braid-mono', preview.text));
  }
  if (key === 'execution' && !reason && !actionBlock && job.conversation_id)
    action(isLiveRunning(job.status) ? tr.steerPreview : tr.recContinue, () =>
      root.querySelector('.braid-followup-input')?.focus()
    );
  action(tr.insTabTrace, () => {
    st.activeTab = 'trace';
    render();
  });
  if (key !== 'approval' && key !== 'delivery')
    action(tr.insTabDiff, () => {
      st.activeTab = 'diff';
      void ctx.ensureDiff();
      render();
    });
  box.appendChild(acts);
  return box;
}
