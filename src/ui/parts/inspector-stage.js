/* Inspector live stage patcher: region signatures and in-place repaint of a running job. */
function createInspectorStage(ctx) {
  const { st, t } = ctx;

  // Mounted regions of the last stage build. A refresh of the same job on the same tab patches
  // these in place instead of tearing the stage down, so scrollTop, focus and selection survive.
  let stage = null;
  const LIVE_ROW_SIG = new WeakMap();

  function sigs() {
    return {
      prompt: promptSig(),
      summary: summarySig(),
      banners: bannerSig(),
      reply: replySig(),
      aside: asideSig(),
    };
  }

  function mark(mounted) {
    mounted.topbarSig = topbarSig();
    stage = mounted;
    return stage;
  }

  const isRunningJob = () => isLiveRunning(st.job && st.job.status);

  function isScrolledUp(node) {
    if (!node) return false;
    if (typeof node.scrollHeight === 'number' && typeof node.clientHeight === 'number') {
      return node.scrollHeight - node.scrollTop - node.clientHeight > SCROLL_STICKY_PX;
    }
    return false;
  }

  function isReadingProtected() {
    if (hasWindowSelection()) return true;
    if (st.stickScroll === false) return true;
    if (isScrolledUp(st.mainScrollEl)) return true;
    if (
      st.timelineScrollEl &&
      st.timelineScrollEl.scrollTop > 0 &&
      isScrolledUp(st.timelineScrollEl)
    ) {
      return true;
    }
    return false;
  }

  function liveState() {
    const clock = liveClockState(st.job, st.detail, t(), Date.now());
    return {
      openKeys: st.liveOpenKeys,
      elapsedMs: clock.elapsedMs,
      liveLabel: clock.label,
      heartbeatAgeSec: clock.heartbeatAgeSec,
      touchedFiles: ctx.resolveTouchedFileCount(),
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

  function resolvedFailure() {
    const replyText = (st.detail && st.detail.result_text) || '';
    return st.rawReply ? null : parseJobFailureReply(replyText);
  }

  function promptSig() {
    const d = st.detail || {};
    return [
      d.prompt || st.job.prompt_preview || '',
      st.detail && st.detailJobId === st.job.id && !st.detailLoading ? 1 : 0,
      d.has_envelope ? 1 : 0,
      d.envelope || '',
      st.promptExpanded ? 1 : 0,
      st.showEnvelope ? 1 : 0,
      st.job.caller_host || '',
      st.job.started_at || '',
      Array.isArray(d.thread_turns) ? d.thread_turns.length : 0,
    ].join('\u0002');
  }

  function summarySig() {
    const d = st.detail || {};
    const steps = ctx.resolveToolCallCount();
    const files = (d.workspace_delta && d.workspace_delta.length) || 0;
    return [st.job.status, st.job.elapsed_ms, steps, files, st.execExpanded ? 1 : 0].join('|');
  }

  function bannerSig() {
    const d = st.detail || {};
    const ctxWin = resolveContextWindow(st.job, d);
    return [
      st.job.status,
      liveStateSource(st.job, d),
      st.job.stale_busy ? 1 : 0,
      st.job.stuck_notice?.count || '',
      ctxWin ? ctxWin.percent : '',
      st.job.recovery?.revision,
      st.job.recovery?.blocked,
      st.recoveryReason,
      st.recoveryPreview?.loading,
      st.recoveryPreview?.text,
      d.recovery?.checked_at,
      d.verification_freshness,
      d.verification ? JSON.stringify(d.verification) : '',
      d.handed_off_from_meta ? 1 : 0,
      d.result_text ? 1 : 0,
      st.detailLoading ? 1 : 0,
      st.showRetryMenu ? 1 : 0,
      st.rawDiagOpen ? 1 : 0,
      st.dispatchingAction ? 1 : 0,
      st.asideOpen ? 1 : 0,
      resolvedFailure() ? 1 : 0,
    ].join('\u0003');
  }

  function replySig() {
    const d = st.detail || {};
    const hasLive = ctx.hasLiveStream() ? 1 : 0;
    return [
      st.detailLoading && !st.detail,
      d.result_text || '',
      deliveryStamp(d),
      d.verification?.ok,
      d.verification_freshness,
      st.rawReply ? 1 : 0,
      hasLive,
      st.rawDiagOpen ? 1 : 0,
      st.job.status,
      st.showHandoffMenu ? 1 : 0,
      st.exportingMd ? 1 : 0,
      st.copyingHandoff ? 1 : 0,
      st.job.finished_at || '',
      st.followupDraft || '',
      st.followupDraftStamp || '',
      st.fullLoading ? 1 : 0,
      st.dispatchingAction ? 1 : 0,
      d.result_truncated ? 1 : 0,
      d.prompt_truncated ? 1 : 0,
      d.full ? 1 : 0,
      st.metricPopover || '',
      st.metricMoreOpen ? 1 : 0,
      st.job.usage_stats?.total_tokens || 0,
      st.job.context_window?.used_tokens || 0,
      Array.isArray(d.thread_turns) ? d.thread_turns.length : 0,
      st.diffRev,
      st.diffJobId === st.job.id ? JSON.stringify(st.diff?.totals || null) : '',
      st.diffComments.length,
      st.retryingCallback || '',
      st.sendingReview ? 1 : 0,
      (st.job.workflow && st.job.workflow.execution_seq) || 0,
      (st.job.workflow && st.job.workflow.phase) || st.job.workflow_phase || '',
      st.job.reason || '',
    ].join('\u0004');
  }

  function asideSig() {
    const d = st.detail || {};
    return [
      deliveryStamp(st.detail || st.job),
      st.cleaningWorktree,
      st.cleanupConfirm?.count,
      st.job.worktree_path,
      ctx.recoveryBlocked('cleanup-worktree'),
      st.job.id,
      st.job.status,
      st.job.elapsed_ms,
      st.job.target,
      st.job.model || '',
      st.job.forked_from || '',
      st.job.worktree_base_commit || '',
      st.detail && st.detail.forked_from_meta ? st.detail.forked_from_meta.target || 1 : 0,
      st.asideOpen ? 1 : 0,
      d.progress ? JSON.stringify(d.progress).length : 0,
      d.workspace_delta ? d.workspace_delta.length : 0,
      st.metricPopover || '',
      st.metricMoreOpen ? 1 : 0,
      st.job.usage_stats?.total_tokens || 0,
      st.job.context_window?.used_tokens || 0,
      Array.isArray(d.thread_turns) ? d.thread_turns.length : 0,
      st.diffRev,
      st.retryingCallback || '',
      st.diffComments.length,
      st.diffFocusFile || '',
    ].join('\u0005');
  }

  function topbarSig() {
    const job = st.job;
    if (!job) return '';
    return [
      job.id,
      job.status,
      job.target,
      job.model || '',
      job.effort || '',
      job.readonly ? 1 : 0,
      job.recovery?.revision,
      job.recovery?.blocked,
      job.worker_state,
      st.detail?.recovery?.blocked,
      JSON.stringify(st.detail?.recovery?.actions),
      st.detail?.recovery?.retryable_channels?.join(),
      ctx.recoveryBlocked(),
      job.archived_at ? 1 : 0,
      job.handed_off_from || '',
      st.detail && st.detail.handed_off_from_meta ? 1 : 0,
      job.forked_from || '',
      st.detail && st.detail.forked_from_meta ? st.detail.forked_from_meta.target || 1 : 0,
      job.worktree_base_commit || '',
      st.activeTab,
      st.asideOpen ? 1 : 0,
      st.detailError,
      st.job._board_stale,
      st.canceling ? 1 : 0,
      st.archiving ? 1 : 0,
      st.deletingId,
      st.deleteConfirm ? 1 : 0,
    ].join('\u0006');
  }

  function tabContentStamp() {
    return [
      st.detailStamp,
      st.detailRev,
      st.diffStamp,
      st.diffRev,
      st.diffMode,
      st.diffLoading ? 1 : 0,
      st.diffComments.length,
      st.activeCommentKey || '',
      st.diffFilterQuery,
      st.diffFocusFile || '',
      st.diffDraftSignature || '',
      st.expandedBursts.size,
      st.collapsedDiffFiles.size,
      st.expandedDiffFiles ? st.expandedDiffFiles.size : 0,
      st.hideGeneratedDiff ? 1 : 0,
    ].join('~');
  }

  function needsRebuild() {
    if (!stage) return true;
    if (stage.tr !== t()) return true;
    if (stage.jobId !== (st.job ? st.job.id : null)) return true;
    if (stage.tab !== st.activeTab) return true;
    if (stage.topbarSig !== topbarSig()) return true;
    if (st.activeTab !== 'conversation') return stage.tabStamp !== tabContentStamp();
    return false;
  }

  function findLiveBody(node) {
    if (!node || typeof node.querySelector !== 'function') return null;
    return node.querySelector('.braid-live-stream-body');
  }

  function buildBannerNodes(tr, failure) {
    const out = [];
    const center = renderRecoveryCenter(ctx, tr);
    if (center) out.push(center);
    const verBox = ctx.renderVerificationBanner(tr);
    if (verBox) out.push(verBox);
    for (const notice of ctx.renderLiveNotices(tr)) out.push(notice);
    const rec = ctx.renderRecoveryBanner(tr, failure);
    if (rec) out.push(rec);
    return out;
  }

  function swapNode(prev, next) {
    if (prev && next && prev.parentNode) prev.replaceWith(next);
    else if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
    return next;
  }

  function patchBanners(tr) {
    const next = buildBannerNodes(tr, resolvedFailure());
    const anchor = stage.reply;
    const host = anchor && anchor.parentNode;
    for (const node of stage.banners) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    if (host) for (const node of next) host.insertBefore(node, anchor);
    stage.banners = next;
  }

  function paintFollowup(tr) {
    const next = ctx.renderQuickFollowupBar(tr);
    const prev = stage.followup;
    if (prev && next) {
      prev.replaceWith(next);
      stage.followup = next;
      return;
    }
    if (prev) {
      if (prev.parentNode) prev.parentNode.removeChild(prev);
      stage.followup = null;
      return;
    }
    if (!next) return;
    ctx.root.appendChild(next);
    stage.followup = next;
  }

  function patchLiveTimeline(tr) {
    const body = stage.liveBody;
    if (!body) return;
    // Follow the live tail only while the reader has not scrolled the fold away from it.
    const protect = isReadingProtected();
    const stick = !protect && isScrollNearBottom(body);
    syncLiveStreamHead(
      stage.reply,
      st.detail && st.detail.timeline,
      tr,
      isRunningJob(),
      liveState()
    );
    const state = liveState();
    const entries = buildLiveEntries(timelineItems());
    if (protect) {
      appendOnlyLiveEntries(body, entries, tr, state);
      return;
    }
    patchKeyedChildren(body, entries, {
      getKey: (entry) => entry.key,
      create: (entry) => {
        const node = renderLiveTimelineEntry(entry, tr, state);
        LIVE_ROW_SIG.set(node, entry.sig);
        return node;
      },
      update: (node, entry) => {
        if (LIVE_ROW_SIG.get(node) === entry.sig) return;
        LIVE_ROW_SIG.set(node, entry.sig);
        adoptLiveEntryContent(node, renderLiveTimelineEntry(entry, tr, state));
      },
    });
    if (stick) scrollNodeToBottom(body, false);
  }

  function appendOnlyLiveEntries(body, entries, tr, state) {
    const existing = new Map();
    for (const node of Array.from(body.children || [])) {
      const key = node?.dataset?.patchKey ?? node?.dataset?.liveKey;
      if (key !== undefined && key !== null) existing.set(String(key), node);
    }
    for (const entry of entries) {
      const found = existing.get(entry.key);
      if (found) {
        if (entry.item && entry.item.kind === 'burst') {
          const list = found.querySelector ? found.querySelector('.braid-live-burst-list') : null;
          const rendered = list ? Array.from(list.children || []) : [];
          if (list && rendered.length < entry.item.items.length) {
            for (const sub of entry.item.items.slice(rendered.length)) {
              const row = renderLiveToolRow(sub.item, tr, sub.key, state);
              LIVE_ROW_SIG.set(row, sub.sig);
              list.appendChild(row);
            }
          }
        }
        continue;
      }
      if (entry.item && entry.item.kind === 'burst') {
        const subNodes = entry.item.items.map((sub) => existing.get(sub.key)).filter(Boolean);
        if (subNodes.length > 0) {
          for (const sub of entry.item.items) {
            if (existing.has(sub.key)) continue;
            const row = renderLiveToolRow(sub.item, tr, sub.key, state);
            if (row.dataset) row.dataset.patchKey = sub.key;
            LIVE_ROW_SIG.set(row, sub.sig);
            body.appendChild(row);
            existing.set(sub.key, row);
          }
          continue;
        }
      }
      const node = renderLiveTimelineEntry(entry, tr, state);
      if (!node) continue;
      if (node.dataset) node.dataset.patchKey = entry.key;
      LIVE_ROW_SIG.set(node, entry.sig);
      body.appendChild(node);
      existing.set(entry.key, node);
    }
  }

  function patchStage() {
    if (!stage || stage.tab !== 'conversation' || !st.job) return;
    const follow = isRunningJob() && st.stickScroll && !isReadingProtected();
    const tr = t();
    const psig = promptSig();
    if (psig !== stage.sigs.prompt) {
      stage.prompt = swapNode(stage.prompt, ctx.renderUserPromptBubble(tr));
      stage.sigs.prompt = psig;
    }
    const ssig = summarySig();
    if (ssig !== stage.sigs.summary) {
      stage.summary = swapNode(stage.summary, ctx.renderExecutionSummary(tr));
      stage.sigs.summary = ssig;
    }
    // The process fold can appear or vanish without changing the summary signature.
    if (stage.summary) stage.summary.hidden = ctx.hasLiveTimeline();
    const bsig = bannerSig();
    if (bsig !== stage.sigs.banners) {
      patchBanners(tr);
      stage.sigs.banners = bsig;
    }
    const rsig = replySig();
    if (rsig !== stage.sigs.reply) {
      if (isReadingProtected() && stage.tab === 'conversation') {
        patchLiveTimeline(tr);
        st.renderDeferred = true;
      } else {
        stage.reply = swapNode(
          stage.reply,
          ctx.renderAssistantReply(tr, { absorbedFailure: Boolean(resolvedFailure()) })
        );
        stage.liveBody = findLiveBody(stage.reply);
        st.timelineScrollEl = stage.liveBody;
        paintFollowup(tr);
        stage.sigs.reply = rsig;
      }
    } else {
      patchLiveTimeline(tr);
    }
    const asig = asideSig();
    if (asig !== stage.sigs.aside) {
      stage.aside = swapNode(stage.aside, ctx.renderMetaAside(tr));
      stage.sigs.aside = asig;
    }
    if (follow) scrollNodeToBottom(st.mainScrollEl, false);
  }

  return {
    mark,
    sigs,
    needsRebuild,
    patchStage,
    buildBannerNodes,
    findLiveBody,
    resolvedFailure,
    isRunningJob,
  };
}
