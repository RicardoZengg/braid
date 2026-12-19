/* Inspector conversation tab: turn strip, prompt bubble, execution summary and reply. */
function createInspectorConversation(ctx) {
  const {
    st,
    adapter,
    activeTrajectoryId,
    render,
    emitCmd,
    ensureDetail,
    getEnabledAgents,
    getUiPrefs,
    onSelectJobId,
  } = ctx;

  function buildCopyHandoffSummaryBtn(tr, className) {
    if (!st.job || isLiveRunning(st.job.status)) return null;
    const btn = el('button', className || 'braid-ghost-btn', tr.handoffSummaryBtn);
    btn.type = 'button';
    btn.disabled = Boolean(st.copyingHandoff);
    btn.setAttribute('data-action', 'copy-handoff-summary');
    btn.title = tr.handoffSummaryTip || tr.handoffSummaryBtn;
    btn.addEventListener('click', () => {
      if (typeof ctx.copyHandoffSummary === 'function') void ctx.copyHandoffSummary();
    });
    return btn;
  }

  function buildTurnStrip(tr) {
    const turns = st.detail && Array.isArray(st.detail.thread_turns) ? st.detail.thread_turns : [];
    if (turns.length <= 1) return null;
    const bar = el('div', 'braid-turn-strip');
    turns.forEach((turn, idx) => {
      const isActive = turn.id === st.job.id;
      const chip = el('button', `braid-turn-chip${isActive ? ' is-active' : ''}`);
      chip.type = 'button';
      chip.setAttribute('aria-selected', String(isActive));
      chip.appendChild(el('span', `braid-wb-dot ${statusTone(turn.status)}`));
      chip.appendChild(el('span', '', tr.insTurnChip(idx + 1, turns.length)));
      if (turn.handed_off_from) {
        const hoTag = el(
          'span',
          'braid-turn-handoff-tag',
          tr.handoffFromShort(turn.handed_off_from_target)
        );
        hoTag.setAttribute('data-turn-handed-off-from', turn.handed_off_from);
        hoTag.title = `${tr.handoffFromBadge(turn.handed_off_from_target)} (${turn.handed_off_from})`;
        chip.appendChild(hoTag);
      }
      chip.title = [
        formatStatusWord(turn.status, tr),
        turn.elapsed_ms ? formatClockDuration(turn.elapsed_ms) : '',
        turn.prompt_preview || turn.id,
      ]
        .filter(Boolean)
        .join(' · ');
      chip.addEventListener('click', () => {
        if (!isActive && typeof onSelectJobId === 'function') onSelectJobId(turn.id, turn);
      });
      bar.appendChild(chip);
    });
    return bar;
  }

  // The strip rides inside the prompt region: that block is what the in-place detail patch
  // repaints, so a thread that only arrives with the detail still mounts its chips. renderNow's
  // own slot must stay empty, otherwise the bar would be mounted twice.
  function renderTurnStrip() {
    return null;
  }

  function renderUserPromptBubble(tr) {
    const promptText = (st.detail && st.detail.prompt) || st.job.prompt_preview || '';
    const hasEnv = Boolean(st.detail && st.detail.has_envelope && st.detail.envelope);
    const isLong = Boolean(promptText && isLongBlock(promptText, 7, 360));
    const isCollapsed = isLong && !st.promptExpanded;
    const wrap = el('div', 'braid-msg-user-wrap');
    const turnBar = buildTurnStrip(tr);
    if (turnBar) {
      // Full width: the prompt column right-aligns each of its children.
      setStyleProp(turnBar, 'align-self', 'stretch');
      wrap.appendChild(turnBar);
    }

    const bubble = el('div', `braid-msg-user${isCollapsed ? ' is-collapsed' : ''}`);
    const body = el('div', 'braid-msg-user-body');
    if (promptText) {
      body.appendChild(
        renderFormattedMarkdown(promptText, {
          copyLabel: tr.copyText,
          copiedLabel: tr.copiedInline,
        })
      );
    } else {
      body.textContent =
        st.detail && st.detailJobId === st.job.id && !st.detailLoading
          ? st.job.id
          : tr.loadingDetail;
    }
    bubble.appendChild(body);
    if (isLong) {
      const toggleBtn = el(
        'button',
        'braid-prompt-expand-btn',
        st.promptExpanded ? `${tr.collapseText} ▴` : `${tr.expandPrompt} ▾`
      );
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', String(st.promptExpanded));
      toggleBtn.addEventListener('click', () => {
        st.promptExpanded = !st.promptExpanded;
        render();
      });
      bubble.appendChild(toggleBtn);
    }
    wrap.appendChild(bubble);

    const meta = el('div', 'braid-msg-user-meta');
    const delegatorLabel = st.job.caller_host
      ? tr.delegatorFrom(String(st.job.caller_host).toUpperCase())
      : tr.delegatorDefault;
    meta.appendChild(el('span', '', delegatorLabel));
    if (st.job.started_at) meta.appendChild(el('span', '', formatTimeTag(st.job.started_at, tr)));
    if (hasEnv) {
      const envBtn = el(
        'button',
        'braid-ghost-btn',
        st.showEnvelope ? tr.envelopeHide : tr.envelopeShow
      );
      envBtn.type = 'button';
      envBtn.addEventListener('click', () => {
        st.showEnvelope = !st.showEnvelope;
        render();
      });
      meta.appendChild(envBtn);
    }
    if (promptText) {
      const cpBtn = el('button', 'braid-ghost-btn', tr.copyText);
      cpBtn.type = 'button';
      cpBtn.addEventListener('click', () => {
        void copyTextSafe(promptText).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
      });
      meta.appendChild(cpBtn);
    }
    wrap.appendChild(meta);

    if (hasEnv && st.showEnvelope) {
      wrap.appendChild(el('pre', 'braid-ins-envelope', st.detail.envelope));
    }
    return wrap;
  }

  function resolveToolCallCount() {
    const tl = st.detail && st.detail.timeline;
    if (tl && Number.isFinite(tl.total_tool_calls)) return tl.total_tool_calls;
    const acts =
      (st.detail && st.detail.progress && st.detail.progress.activities) ||
      (st.job && st.job.recent_activities) ||
      [];
    return acts.length;
  }

  function resolveTouchedFileCount() {
    return (
      (st.detail && st.detail.workspace_delta && st.detail.workspace_delta.length) ||
      (st.detail &&
        st.detail.progress &&
        st.detail.progress.touched_files &&
        st.detail.progress.touched_files.length) ||
      0
    );
  }

  function renderExecutionSummary(tr) {
    const files = resolveTouchedFileCount();
    const steps = resolveToolCallCount();
    const dur = formatClockDuration(st.job.elapsed_ms);
    const label = tr.insExecSummary(formatStatusWord(st.job.status, tr), dur, steps, files);

    const wrap = el('div', 'braid-exec-summary');
    // The folded process head already carries these counts, so the old bar steps aside.
    wrap.hidden = timelineItems().length > 0;
    const btn = el('button', 'braid-exec-summary-btn');
    btn.type = 'button';
    btn.appendChild(statusIcon(st.job.status));
    btn.appendChild(el('span', '', label));
    btn.appendChild(el('span', '', st.execExpanded ? '▴' : '▾'));
    btn.addEventListener('click', () => {
      st.execExpanded = !st.execExpanded;
      render();
    });
    wrap.appendChild(btn);

    if (st.execExpanded) {
      const box = el('div', 'braid-exec-detail');
      box.appendChild(buildLifecycleStepper(st.job, tr));
      if (steps > 0) {
        const jumpBtn = el('button', 'braid-ins-link-btn', tr.traceSummary(steps, files));
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => {
          st.activeTab = 'trace';
          render();
        });
        box.appendChild(jumpBtn);
      }
      wrap.appendChild(box);
    }
    return wrap;
  }

  function hasLiveStream() {
    const tl = st.detail && st.detail.timeline;
    if (!tl) return false;
    return Boolean(
      (Array.isArray(tl.items) && tl.items.length > 0) ||
      tl.streaming_text ||
      (st.detail.progress && st.detail.progress.latest_text)
    );
  }

  function liveStreamState(tr) {
    const clock = liveClockState(st.job, st.detail, tr, Date.now());
    return {
      openKeys: st.liveOpenKeys,
      elapsedMs: clock.elapsedMs,
      liveLabel: clock.label,
      heartbeatAgeSec: clock.heartbeatAgeSec,
      touchedFiles: resolveTouchedFileCount(),
      procOpen: st.liveProcOpen,
      onProcToggle: (open) => {
        st.liveProcOpen = open;
      },
      onToggle: (key, open) => {
        if (open) st.liveOpenKeys.add(key);
        else st.liveOpenKeys.delete(key);
      },
    };
  }

  function timelineItems() {
    const tl = st.detail && st.detail.timeline;
    return tl && Array.isArray(tl.items) ? tl.items : [];
  }

  function hasLiveTimeline() {
    return timelineItems().length > 0;
  }

  function resolveTurnInfo() {
    const turns = st.detail && Array.isArray(st.detail.thread_turns) ? st.detail.thread_turns : [];
    const ids = turns.length
      ? turns.map((turn) => turn && turn.id).filter(Boolean)
      : st.detail && Array.isArray(st.detail.thread_job_ids)
        ? st.detail.thread_job_ids
        : [];
    const total = ids.length || 1;
    const idx = st.job ? ids.indexOf(st.job.id) : -1;
    return { index: idx >= 0 ? idx + 1 : 1, total };
  }

  function appendCompletionRow(host, key, value, attr) {
    if (value === undefined || value === null || value === '') return null;
    const row = el('div', 'braid-completion-item');
    row.appendChild(el('span', 'braid-completion-k', key));
    const val = el('span', 'braid-completion-v', String(value));
    if (attr) val.setAttribute(attr, String(value));
    row.appendChild(val);
    host.appendChild(row);
    return val;
  }

  function renderCompletionVerification(tr) {
    const v = (st.detail && st.detail.verification) || (st.job && st.job.verification) || null;
    if (!v) return null;
    const freshness =
      (st.detail && st.detail.verification_freshness) ||
      (st.job && st.job.verification_freshness) ||
      null;
    const { state } = verificationTone(v, freshness);
    const box = el('details', `braid-completion-verify is-${state}`);
    box.setAttribute('data-completion-verify', 'true');
    box.setAttribute('data-verify-state', state);
    const summary = el('summary', 'braid-completion-verify-summary');
    summary.appendChild(el('span', 'braid-ins-k', tr.insVerifyTitle));
    summary.appendChild(
      el('span', `braid-verify-badge is-${state}`, verificationBadgeText(v, freshness, tr))
    );
    if (v.duration_ms !== undefined && v.duration_ms !== null) {
      summary.appendChild(
        el('span', 'braid-ins-muted braid-mono', formatClockDuration(v.duration_ms))
      );
    }
    box.appendChild(summary);
    const body = el('div', 'braid-completion-verify-body');
    appendCompletionRow(body, tr.verifyCommandLabel, v.command || '—', 'data-verify-command');
    appendCompletionRow(
      body,
      tr.verifyExitCodeLabel,
      v.exit_code != null ? String(v.exit_code) : '—',
      'data-verify-exit-code'
    );
    appendCompletionRow(
      body,
      tr.verifyDurationLabel,
      v.duration_ms != null ? formatClockDuration(v.duration_ms) : '—',
      null
    );
    const verifyDurRow = body.children[body.children.length - 1];
    if (verifyDurRow && v.duration_ms != null) {
      const val = verifyDurRow.children && verifyDurRow.children[1];
      if (val) val.setAttribute('data-verify-duration', String(v.duration_ms));
    }
    if (v.stdout_tail) {
      const pre = el('pre', 'braid-ins-raw braid-mono', v.stdout_tail);
      pre.setAttribute('data-verify-log', 'true');
      body.appendChild(pre);
    }
    box.appendChild(body);
    return box;
  }

  function renderCompletionReinject(tr, job, detail) {
    const reinject = (detail && detail.report_reinject) || job.report_reinject || null;
    const history = Array.isArray(detail?.report_reinject_history)
      ? detail.report_reinject_history
      : [];
    const hasCurrent = Boolean(reinject && reinject.status);
    if (!hasCurrent && history.length === 0) return null;
    const wrap = el('div', 'braid-completion-reinjects');
    const buildBox = (receipt, isOld) => {
      const box = el('div', `braid-completion-reinject${isOld ? ' is-previous' : ''}`);
      if (isOld) box.setAttribute('data-reinject-history', 'true');
      else box.setAttribute('data-reinject-detail', 'true');
      box.setAttribute('data-reinject-status', receipt.status);
      box.appendChild(el('span', 'braid-ins-k', tr.insReinjectTitle));
      box.appendChild(el('span', 'braid-completion-v', reinjectStatusLabel(receipt, tr)));
      if (receipt.reason) {
        const reason = el('span', 'braid-ins-muted braid-mono', String(receipt.reason));
        reason.setAttribute('data-reinject-reason', 'true');
        box.appendChild(reason);
      }
      return box;
    };
    for (const old of history) if (old && old.status) wrap.appendChild(buildBox(old, true));
    if (hasCurrent) wrap.appendChild(buildBox(reinject, false));
    return wrap;
  }

  function renderCompletionCallbacks(tr, job, detail) {
    const raw = detail?.callback_receipts ?? job.callback_receipts;
    if ((raw === undefined || raw === null) && (!detail || isLiveRunning(job.status))) return null;
    const receipts = collectCallbackReceipts(detail, job);
    const currentSeq = Number(
      (job.workflow && job.workflow.execution_seq) ??
        detail?.workflow?.execution_seq ??
        detail?.job?.workflow?.execution_seq ??
        1
    );
    const currentList = Array.isArray(raw) ? raw.filter((item) => item && item.kind) : [];
    const currentReceipts = currentList.filter(
      (item) => Number(item.execution_seq ?? currentSeq) === currentSeq
    );
    const callbacks = summarizeCallbackStatus(
      Array.isArray(raw) ? (currentReceipts.length ? currentReceipts : raw) : raw
    );
    const wrap = el('div', 'braid-completion-callbacks');
    if (callbacks) {
      const agg = el('div', 'braid-completion-callback-aggregate');
      agg.setAttribute('data-callback-status', callbacks.status);
      agg.appendChild(el('span', 'braid-ins-k', tr.insCallbackTitle));
      agg.appendChild(
        el(
          'span',
          `braid-completion-v ${callbackStatusTone(callbacks.status)}`,
          callbackStatusLabel(callbacks, tr)
        )
      );
      wrap.appendChild(agg);
    } else if (!isLiveRunning(job.status)) {
      const missing = el('div', 'braid-completion-callback-missing');
      missing.setAttribute('data-callback-status', 'missing');
      missing.appendChild(el('span', 'braid-ins-k', tr.insCallbackTitle));
      missing.appendChild(el('span', 'braid-completion-v', tr.callbackMissing));
      wrap.appendChild(missing);
    }
    if (receipts.length > 0) {
      const { groups } = groupCallbackReceipts(receipts, job, currentSeq);
      for (const [seq, items] of groups) {
        const groupBox = el('div', 'braid-completion-callback-round');
        groupBox.setAttribute('data-callback-round', String(seq));
        if (groups.length > 1) {
          groupBox.appendChild(
            el(
              'div',
              'braid-completion-callback-round-title',
              seq === currentSeq ? tr.callbackExecRound(seq) : tr.callbackPreviousRound(seq)
            )
          );
        }
        for (const item of items) {
          const status = callbackChannelStatus(item);
          const row = el('div', `braid-callback-channel-row is-${status}`);
          row.setAttribute('data-callback-channel', item.kind);
          row.setAttribute('data-callback-kind', item.kind);
          row.setAttribute('data-callback-status', status);
          row.setAttribute('data-callback-execution-seq', String(seq));
          row.appendChild(el('span', 'braid-callback-kind', callbackKindLabel(item.kind, tr)));
          row.appendChild(
            el('span', `braid-status-chip ${callbackToneClass(status)}`, callbackLabel(status, tr))
          );
          const code = callbackChannelCodeText(item);
          if (code) row.appendChild(el('span', 'braid-callback-code braid-mono', code));
          const reason = redactExportMarkdown(item.error || '');
          if (reason) row.appendChild(el('span', 'braid-callback-reason braid-mono', reason));
          const det = el('details', 'braid-callback-details');
          det.appendChild(
            el('summary', 'braid-callback-details-summary', tr.callbackDetailsToggle)
          );
          const rows = el('div', 'braid-callback-detail-rows');
          appendCompletionRow(
            rows,
            tr.callbackExecRound(seq),
            String(seq),
            'data-callback-exec-seq'
          );
          if (item.status_code != null) {
            appendCompletionRow(rows, 'HTTP', `HTTP ${item.status_code}`, 'data-callback-http');
          }
          if (item.exit_code != null) {
            appendCompletionRow(rows, 'Exit', `exit ${item.exit_code}`, 'data-callback-exit');
          }
          if (item.attempts) {
            appendCompletionRow(
              rows,
              tr.callbackAttempts(item.attempts),
              String(item.attempts),
              'data-callback-attempts'
            );
          }
          const idem = callbackIdempotencyKeyFor(job, item);
          if (idem) {
            appendCompletionRow(
              rows,
              tr.callbackIdempotencyKey,
              idem,
              'data-callback-idempotency-key'
            );
          }
          if (item.at) appendCompletionRow(rows, tr.callbackAt, item.at, 'data-callback-at');
          det.appendChild(rows);
          row.appendChild(det);
          if (status === 'unknown') {
            const notice = el(
              'span',
              'braid-callback-unknown-notice',
              tr.callbackUnknownVerifyNotice
            );
            notice.setAttribute('data-callback-unknown-notice', 'true');
            row.appendChild(notice);
          }
          groupBox.appendChild(row);
        }
        wrap.appendChild(groupBox);
      }
    }
    if (wrap.children.length === 0) return null;
    return wrap;
  }

  function renderNextStep(tr) {
    const job = st.job;
    if (!job) return null;
    const status = String(job.status || '');
    const wf =
      (job.workflow && job.workflow) ||
      (st.detail && st.detail.workflow) ||
      (st.detail && st.detail.job && st.detail.job.workflow) ||
      null;
    const wfPhase = (wf && wf.phase) || job.workflow_phase || '';
    const seq = Number((wf && wf.execution_seq) ?? job.execution_seq ?? 1);
    const reason = String(job.reason || '');
    const waiting =
      status === 'attention' && (reason === 'waiting_approval' || wfPhase === 'waiting_approval');
    let kind;
    let title;
    let desc;
    if (waiting) {
      kind = 'waiting_approval';
      title = tr.nextStepWaitingApprovalTitle;
      desc = tr.nextStepWaitingApprovalDesc;
    } else if (status === 'error' || status === 'crashed') {
      kind = 'error';
      title = tr.nextStepErrorTitle;
      desc = tr.nextStepErrorDesc;
    } else if (status === 'attention') {
      kind = 'attention';
      title = tr.nextStepAttentionTitle;
      desc = tr.nextStepAttentionDesc;
    } else if (seq > 1) {
      kind = 'resumed';
      title = tr.nextStepResumedTitle(seq);
      desc = tr.nextStepResumedDesc;
    } else {
      return null;
    }
    const box = el('div', `braid-next-step is-${kind}`);
    box.setAttribute('data-next-step', kind);
    const head = el('div', 'braid-next-step-head');
    head.appendChild(el('span', 'braid-next-step-label', tr.nextStepTitle));
    head.appendChild(el('strong', 'braid-next-step-title', title));
    box.appendChild(head);
    box.appendChild(el('div', 'braid-next-step-desc', desc));
    const actions = el('div', 'braid-next-step-actions');
    const diffBtn = el('button', 'braid-mini-btn', tr.insOpenDiffBtn);
    diffBtn.type = 'button';
    diffBtn.setAttribute('data-action', 'open-diff');
    diffBtn.addEventListener('click', () => {
      if (typeof ctx.openDiffView === 'function') ctx.openDiffView();
      else {
        st.activeTab = 'diff';
        if (typeof ctx.ensureDiff === 'function') void ctx.ensureDiff();
        render();
      }
    });
    actions.appendChild(diffBtn);
    if (!isLiveRunning(status) && adapter && typeof adapter.restartJob === 'function') {
      const retryBtn = el('button', 'braid-mini-btn', tr.insQuickRetryBtn);
      retryBtn.type = 'button';
      retryBtn.disabled = Boolean(st.dispatchingAction);
      retryBtn.setAttribute('data-action', 'restart-job');
      retryBtn.addEventListener('click', () => {
        if (typeof ctx.handleQuickRetry === 'function') void ctx.handleQuickRetry();
      });
      actions.appendChild(retryBtn);
    }
    const alts = enabledAgentAlternatives(job.target, getEnabledAgents(), getUiPrefs());
    if (!isLiveRunning(status) && alts.length > 0) {
      const hoBtn = el('button', 'braid-mini-btn', tr.insQuickHandoffBtn);
      hoBtn.type = 'button';
      hoBtn.setAttribute('data-action', 'handoff-from-summary');
      hoBtn.addEventListener('click', () => {
        st.showHandoffMenu = true;
        render();
      });
      actions.appendChild(hoBtn);
    }
    box.appendChild(actions);
    return box;
  }

  function renderCompletionSummary(tr) {
    const job = st.job;
    if (!job) return null;
    const d = st.detail || {};
    const jobData = d.job || job;
    const wrap = el('div', 'braid-completion-summary');
    wrap.setAttribute('data-completion-summary', 'true');
    wrap.setAttribute('data-exec-status', String(job.status || ''));
    const exitCode = jobExecutionExitCode(job);
    if (exitCode !== null) wrap.setAttribute('data-exec-exit-code', String(exitCode));

    const head = el('div', 'braid-completion-head');
    head.appendChild(el('span', 'braid-completion-title', tr.insCompletionTitle));
    head.appendChild(
      el('span', `braid-status-chip ${statusTone(job.status)}`, formatStatusWord(job.status, tr))
    );
    const turn = resolveTurnInfo();
    const turnChip = el('span', 'braid-turn-indicator', tr.insTurnChip(turn.index, turn.total));
    turnChip.setAttribute('data-turn-indicator', `${turn.index}/${turn.total}`);
    head.appendChild(turnChip);
    if (exitCode !== null) {
      const exitChip = el('span', 'braid-completion-exit', tr.insExecExitCodeValue(exitCode));
      exitChip.setAttribute('data-exec-exit-code', String(exitCode));
      head.appendChild(exitChip);
    }
    wrap.appendChild(head);

    const grid = el('div', 'braid-completion-grid');
    if (job.started_at) {
      const dispatched = appendCompletionRow(
        grid,
        tr.insDispatchedAt,
        formatTimeTag(job.started_at, tr) || job.started_at,
        null
      );
      if (dispatched) {
        dispatched.setAttribute('data-started-at', String(job.started_at));
        dispatched.title = String(job.started_at);
      }
    }
    const elapsedNode = appendCompletionRow(
      grid,
      tr.insElapsed,
      formatClockDuration(job.elapsed_ms),
      null
    );
    if (elapsedNode) {
      elapsedNode.setAttribute('data-elapsed-ms', String(Number(job.elapsed_ms) || 0));
    }
    const fileCount = resolveTouchedFileCount();
    const filesNode = appendCompletionRow(
      grid,
      tr.insChangedFiles,
      tr.insChangedFilesCount(fileCount),
      null
    );
    if (filesNode) filesNode.setAttribute('data-changed-files', String(fileCount));
    const diffTotals = st.diff && st.diffJobId === job.id && st.diff.totals ? st.diff.totals : null;
    if (diffTotals) {
      const diffNode = appendCompletionRow(
        grid,
        tr.insDiffLines,
        tr.insDiffTotals(Number(diffTotals.added) || 0, Number(diffTotals.removed) || 0),
        'data-diff-totals'
      );
      if (diffNode) diffNode.setAttribute('data-diff-added', String(Number(diffTotals.added) || 0));
      if (diffNode) {
        diffNode.setAttribute('data-diff-removed', String(Number(diffTotals.removed) || 0));
      }
    }
    const usage = extractUsageSummary(jobData);
    if (usage) {
      const total =
        Number(jobData.usage_stats?.total_tokens) ||
        (Number(usage.input) || 0) + (Number(usage.output) || 0);
      if (total > 0) {
        const tokenNode = appendCompletionRow(
          grid,
          tr.insTokenUsage,
          tr.insTokensValue(formatNumberCompact(total)),
          null
        );
        if (tokenNode) tokenNode.setAttribute('data-token-usage', String(total));
      }
    }
    wrap.appendChild(grid);

    const verifyBox = renderCompletionVerification(tr);
    if (verifyBox) wrap.appendChild(verifyBox);
    const reinjectBox = renderCompletionReinject(tr, job, d);
    if (reinjectBox) wrap.appendChild(reinjectBox);
    const callbacksBox = renderCompletionCallbacks(tr, job, d);
    if (callbacksBox) wrap.appendChild(callbacksBox);
    const nextStep = renderNextStep(tr);
    if (nextStep) wrap.appendChild(nextStep);

    const actions = el('div', 'braid-completion-actions');
    const openDiff = el('button', 'braid-mini-btn', tr.insOpenDiffBtn);
    openDiff.type = 'button';
    openDiff.setAttribute('data-action', 'open-diff');
    openDiff.addEventListener('click', () => {
      if (typeof ctx.openDiffView === 'function') ctx.openDiffView();
      else {
        st.activeTab = 'diff';
        if (typeof ctx.ensureDiff === 'function') void ctx.ensureDiff();
        render();
      }
    });
    actions.appendChild(openDiff);
    const handoffSummaryBtn = buildCopyHandoffSummaryBtn(tr, 'braid-mini-btn');
    if (handoffSummaryBtn) actions.appendChild(handoffSummaryBtn);
    const canFork =
      !isLiveRunning(job.status) &&
      adapter &&
      (typeof adapter.forkJob === 'function' || typeof adapter.prefillInput === 'function');
    if (canFork) {
      const forkBtn = el('button', 'braid-mini-btn', tr.forkBtn);
      forkBtn.type = 'button';
      forkBtn.disabled = Boolean(st.dispatchingAction);
      forkBtn.setAttribute('data-action', 'fork-job');
      forkBtn.title = tr.forkBtnTip;
      forkBtn.addEventListener('click', () => {
        if (typeof ctx.handleForkJob === 'function') void ctx.handleForkJob();
      });
      actions.appendChild(forkBtn);
    }
    if (adapter && typeof adapter.restartJob === 'function') {
      const retryBtn = el('button', 'braid-mini-btn', tr.insQuickRetryBtn);
      retryBtn.type = 'button';
      retryBtn.disabled = Boolean(st.dispatchingAction);
      retryBtn.setAttribute('data-action', 'restart-job');
      retryBtn.addEventListener('click', () => {
        if (typeof ctx.handleQuickRetry === 'function') void ctx.handleQuickRetry();
      });
      actions.appendChild(retryBtn);
    }
    const alts = enabledAgentAlternatives(job.target, getEnabledAgents(), getUiPrefs());
    if (alts.length > 0) {
      const hoBtn = el('button', 'braid-mini-btn', tr.insQuickHandoffBtn);
      hoBtn.type = 'button';
      hoBtn.setAttribute('data-action', 'handoff-from-summary');
      hoBtn.addEventListener('click', () => {
        st.showHandoffMenu = true;
        render();
      });
      actions.appendChild(hoBtn);
    }
    if (st.diffComments.length > 0) {
      const reviewBtn = el('button', 'braid-ins-btn is-primary', tr.diffContinueWithReviewBtn);
      reviewBtn.type = 'button';
      reviewBtn.disabled = Boolean(st.sendingReview);
      reviewBtn.setAttribute('data-action', 'continue-with-review');
      reviewBtn.addEventListener('click', () => {
        if (typeof ctx.continueWithReview === 'function') void ctx.continueWithReview();
      });
      actions.appendChild(reviewBtn);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  function renderAssistantReply(tr, { absorbedFailure = false } = {}) {
    const replyText = (st.detail && st.detail.result_text) || '';
    const box = el('div', 'braid-msg-assistant');
    const isRunning = st.job.status === 'running' || st.job.status === 'queued';

    if (st.detailLoading && !st.detail) {
      box.appendChild(el('div', 'braid-ins-muted', tr.loadingDetail));
      return box;
    }
    if (!replyText) {
      // A running job with recorded events must never sit on "waiting for output…".
      if (hasLiveStream()) {
        box.appendChild(renderLiveStream(st.detail.timeline, tr, isRunning, liveStreamState(tr)));
        if (isRunning) {
          const runningNext = renderNextStep(tr);
          if (runningNext) box.appendChild(runningNext);
          return box;
        }
        const completion = renderCompletionSummary(tr);
        if (completion) box.appendChild(completion);
        return box;
      }
      box.appendChild(el('div', 'braid-ins-muted', tr.noReplyYet));
      if (isRunning) {
        const runningNext = renderNextStep(tr);
        if (runningNext) box.appendChild(runningNext);
        return box;
      }
      const completion = renderCompletionSummary(tr);
      if (completion) box.appendChild(completion);
      return box;
    }
    // A settled delegation keeps its process fold — collapsed — above the final answer.
    if (timelineItems().length > 0) {
      box.appendChild(renderLiveStream(st.detail.timeline, tr, isRunning, liveStreamState(tr)));
    }
    const failure = !st.rawReply ? parseJobFailureReply(replyText) : null;
    if (st.rawReply) {
      box.appendChild(el('pre', 'braid-ins-raw braid-mono', replyText));
    } else if (failure && absorbedFailure) {
      // Diagnostics are already folded into the single recovery banner above — avoid stacked boxes.
    } else if (failure) {
      box.appendChild(
        buildFailureCallout(failure, tr, Boolean(st.rawDiagOpen), () => {
          st.rawDiagOpen = !st.rawDiagOpen;
          render();
        })
      );
    } else {
      const mdWrap = el('div', 'braid-ins-md');
      mdWrap.appendChild(
        renderFormattedMarkdown(replyText, {
          copyLabel: tr.copyText,
          copiedLabel: tr.copiedInline,
        })
      );
      box.appendChild(mdWrap);
    }
    if (
      st.detail &&
      (st.detail.result_truncated || st.detail.prompt_truncated) &&
      !st.detail.full
    ) {
      const bar = el('div', 'braid-ins-trunc-bar');
      bar.appendChild(el('span', 'braid-ins-muted', tr.truncatedHint));
      const fullBtn = el(
        'button',
        'braid-mini-btn',
        st.fullLoading ? tr.loadingFull : tr.loadFullBtn
      );
      fullBtn.type = 'button';
      fullBtn.disabled = st.fullLoading;
      fullBtn.addEventListener('click', () => void ensureDetail(true));
      bar.appendChild(fullBtn);
      box.appendChild(bar);
    }

    if (!isRunning) {
      const d = st.detail || st.job;
      const summary = el('div', 'braid-result-summary');
      summary.setAttribute('data-result-summary', 'true');
      summary.appendChild(
        el(
          'span',
          `braid-status-chip ${statusTone(st.job.status)}`,
          formatStatusWord(st.job.status, tr)
        )
      );
      const verification = d.verification || st.job.verification;
      if (verification) {
        const stale = d.verification_freshness === 'stale';
        const passed = stale ? tr.verifyStaleBadge : tr.verifyPassedBadge;
        const verifyTone = !verification.ok ? 'is-error' : stale ? 'is-attention' : 'is-done';
        const verifyChip = el(
          'span',
          `braid-status-chip ${verifyTone}`,
          verification.ok ? passed : tr.verifyFailedBadge
        );
        verifyChip.setAttribute(
          'data-verify-state',
          !verification.ok ? 'fail' : stale ? 'stale' : 'pass'
        );
        summary.appendChild(verifyChip);
      }
      const callbacks = summarizeCallbackStatus(d.callback_receipts);
      if (callbacks) {
        const callbackTone =
          callbacks.status === 'delivered'
            ? 'is-done'
            : callbacks.status === 'failed'
              ? 'is-error'
              : 'is-attention';
        const callbackChip = el(
          'span',
          `braid-status-chip ${callbackTone}`,
          callbackStatusLabel(callbacks, tr)
        );
        callbackChip.setAttribute('data-callback-status', callbacks.status);
        summary.appendChild(callbackChip);
      }
      if (d.report_reinject && d.report_reinject.status) {
        const reinjectTone =
          d.report_reinject.status === 'delivered'
            ? 'is-done'
            : d.report_reinject.status === 'dropped'
              ? 'is-error'
              : 'is-attention';
        const reinjectChip = el(
          'span',
          `braid-status-chip ${reinjectTone}`,
          reinjectStatusLabel(d.report_reinject, tr)
        );
        reinjectChip.setAttribute('data-reinject-status', d.report_reinject.status);
        summary.appendChild(reinjectChip);
      }
      box.appendChild(summary);
    }

    const completion = isRunning ? null : renderCompletionSummary(tr);
    if (completion) box.appendChild(completion);
    if (isRunning) {
      const runningNext = renderNextStep(tr);
      if (runningNext) box.appendChild(runningNext);
    }

    // Quiet Claude-style bottom action & token footer
    const foot = el('div', 'braid-msg-foot');
    const acts = el('div', 'braid-msg-foot-actions');
    const cpBtn = el('button', 'braid-ghost-btn', tr.copyText);
    cpBtn.type = 'button';
    cpBtn.addEventListener('click', () => {
      void copyTextSafe(replyText).then((ok) => ok && showBraidToast(tr.copiedInline, 'ok'));
    });
    acts.appendChild(cpBtn);

    const modeBtn = el('button', 'braid-ghost-btn', st.rawReply ? tr.modeRendered : tr.modeRaw);
    modeBtn.type = 'button';
    modeBtn.addEventListener('click', () => {
      st.rawReply = !st.rawReply;
      render();
    });
    acts.appendChild(modeBtn);

    const mdBtn = el('button', 'braid-ghost-btn', tr.insExportMd);
    mdBtn.type = 'button';
    mdBtn.disabled = Boolean(st.exportingMd);
    mdBtn.setAttribute('data-action', 'export-markdown');
    mdBtn.addEventListener('click', async () => {
      if (st.exportingMd) return;
      let md = '';
      if (adapter && typeof adapter.exportMarkdown === 'function') {
        st.exportingMd = true;
        render();
        try {
          const res = await adapter.exportMarkdown(st.job.id, {
            trajectoryId: activeTrajectoryId(),
            includeThread: true,
          });
          if (res && res.ok && typeof res.markdown === 'string') md = res.markdown;
        } catch {
          /* fall back to client-side redacted markdown */
        } finally {
          st.exportingMd = false;
          if (!st.destroyed) render();
        }
      }
      if (!md) md = buildJobMarkdownExport(st.job, st.detail);
      const ok = await copyTextSafe(md);
      if (ok) showBraidToast(tr.insExportMdToast || tr.copiedInline, 'ok');
    });
    acts.appendChild(mdBtn);

    const handoffSummaryBtn = buildCopyHandoffSummaryBtn(tr, 'braid-ghost-btn');
    if (handoffSummaryBtn) acts.appendChild(handoffSummaryBtn);

    if (st.job.status !== 'running') {
      const contBtn = el('button', 'braid-ghost-btn', tr.continueCopy);
      contBtn.type = 'button';
      contBtn.addEventListener('click', () => emitCmd(buildContinueCmd(st.job)));
      acts.appendChild(contBtn);

      const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents(), getUiPrefs());
      if (alts.length > 0) {
        const hoBtn = el('button', 'braid-ghost-btn', `${tr.handoffBtn} ▾`);
        hoBtn.type = 'button';
        hoBtn.setAttribute('data-action', 'toggle-handoff');
        hoBtn.addEventListener('click', () => {
          st.showHandoffMenu = !st.showHandoffMenu;
          render();
        });
        acts.appendChild(hoBtn);
      }
    }
    const jobData = (st.detail && st.detail.job) || st.job;
    const usage = extractUsageSummary(jobData);
    const metricsRow = renderInspectorMetrics(tr, st, {
      slot: 'footer',
      steps: resolveToolCallCount(),
      usage,
      usageStats: jobData.usage_stats || null,
      telemetry:
        jobData.telemetry || (st.detail && st.detail.timeline && st.detail.timeline.telemetry),
      threadUsage: (st.detail && st.detail.thread_usage) || null,
      rerender: render,
      onHandoff: handoffAction(st.job, () => {
        st.showHandoffMenu = true;
        render();
      }),
    });
    if (metricsRow) acts.appendChild(metricsRow);
    foot.appendChild(acts);

    const meta = el('div', 'braid-msg-foot-meta braid-mono');
    if (usage) {
      const total =
        Number(jobData.usage_stats?.total_tokens) ||
        (Number(usage.input) || 0) + (Number(usage.output) || 0);
      if (total > 0) meta.appendChild(el('span', '', `${formatNumberCompact(total)} tok`));
    }
    if (st.job.finished_at || st.job.started_at) {
      meta.appendChild(el('span', '', formatTimeTag(st.job.finished_at || st.job.started_at, tr)));
    }
    foot.appendChild(meta);
    box.appendChild(foot);

    if (st.showHandoffMenu && st.job.status !== 'running') {
      const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents(), getUiPrefs());
      if (alts.length > 0) {
        const hoRow = el('div', 'braid-rec-alts');
        for (const alt of alts) {
          const b = el('button', 'braid-mini-btn', `→ ${alt}`);
          b.type = 'button';
          b.disabled = Boolean(st.dispatchingAction);
          b.setAttribute('data-handoff-agent', alt);
          b.addEventListener('click', () => void ctx.triggerHandoffTo(alt));
          hoRow.appendChild(b);
        }
        box.appendChild(hoRow);
      }
    }
    return box;
  }

  function renderSplitView(tr) {
    const split = el('div', 'braid-ins-split');
    const left = el('section', 'braid-ins-split-col');
    const lHdr = el('div', 'braid-ins-sec-hdr');
    lHdr.appendChild(el('span', '', tr.queryLabel));
    left.appendChild(lHdr);
    left.appendChild(renderUserPromptBubble(tr));
    split.appendChild(left);

    const right = el('section', 'braid-ins-split-col');
    const rHdr = el('div', 'braid-ins-sec-hdr');
    rHdr.appendChild(
      el('span', '', `${st.job.target} · ${shortModelLabel(st.job.model, st.job.effort)}`)
    );
    right.appendChild(rHdr);
    right.appendChild(renderAssistantReply(tr));
    split.appendChild(right);
    return split;
  }

  return {
    renderTurnStrip,
    renderUserPromptBubble,
    resolveToolCallCount,
    resolveTouchedFileCount,
    renderExecutionSummary,
    hasLiveStream,
    hasLiveTimeline,
    renderAssistantReply,
    renderSplitView,
  };
}
