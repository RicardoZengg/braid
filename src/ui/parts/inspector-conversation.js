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
    onSelectJobId,
  } = ctx;

  function buildTurnStrip(tr) {
    const turns = st.detail && Array.isArray(st.detail.thread_turns) ? st.detail.thread_turns : [];
    if (turns.length <= 1) return null;
    const bar = el('div', 'braid-turn-strip');
    turns.forEach((turn, idx) => {
      const isActive = turn.id === st.job.id;
      const chip = el('button', `braid-turn-chip${isActive ? ' is-active' : ''}`);
      chip.type = 'button';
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
        return box;
      }
      box.appendChild(el('div', 'braid-ins-muted', tr.noReplyYet));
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
      const labels = [formatStatusWord(st.job.status, tr)];
      if (d.verification) {
        const passed =
          d.verification_freshness === 'stale' ? tr.verifyStaleBadge : tr.verifyPassedBadge;
        labels.push(d.verification.ok ? passed : tr.verifyFailedBadge);
      }
      labels.push(callbackStatusLabel(summarizeCallbackStatus(d.callback_receipts), tr));
      labels.push(reinjectStatusLabel(d.report_reinject, tr));
      box.appendChild(el('div', 'braid-ins-muted', labels.filter(Boolean).join(' · ')));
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

    if (st.job.status !== 'running') {
      const contBtn = el('button', 'braid-ghost-btn', tr.continueCopy);
      contBtn.type = 'button';
      contBtn.addEventListener('click', () => emitCmd(buildContinueCmd(st.job)));
      acts.appendChild(contBtn);

      if (st.job.target !== 'flow') {
        const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents());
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

    if (st.showHandoffMenu && st.job.status !== 'running' && st.job.target !== 'flow') {
      const alts = enabledAgentAlternatives(st.job.target, getEnabledAgents());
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
