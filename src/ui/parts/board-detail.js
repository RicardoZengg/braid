/* Board expanded detail: query/reply stack, trace box, file pills and footer actions. */
function createBoardDetail(ctx) {
  const { state, t, adapter } = ctx;

  function updateTraceBox(detailRec, job, detail) {
    const tr = t();
    const isRunning = job.status === 'running';
    const progress = (detail && detail.progress) || {};
    const timeline = detail && detail.timeline;
    // A clean done can unlink progress.json, so fall back to the event timeline / git delta.
    const timelineTools =
      timeline && Array.isArray(timeline.items)
        ? timeline.items.filter((item) => item && item.kind === 'tool')
        : [];
    const acts =
      (progress.activities && progress.activities.length ? progress.activities : null) ||
      (timelineTools.length > 0 ? timelineTools : null) ||
      (progress.recent_activities && progress.recent_activities.length
        ? progress.recent_activities
        : null) ||
      job.recent_activities ||
      [];
    const files =
      (progress.touched_files && progress.touched_files.length ? progress.touched_files : null) ||
      (detail && detail.workspace_delta && detail.workspace_delta.length
        ? detail.workspace_delta
        : null) ||
      job.touched_files ||
      [];
    const toolTotal =
      timeline && Number.isFinite(timeline.total_tool_calls)
        ? timeline.total_tool_calls
        : acts.length;
    const steps = collapseActivities(acts);
    const visible = isRunning || steps.length > 0 || toolTotal > 0;
    detailRec.traceBox.hidden = !visible;
    if (!visible) return;

    // Running jobs auto-show the latest activity so monitoring needs zero clicks; finished jobs
    // stay collapsed unless the user opened them.
    const isOpen =
      state.expandedTraces.has(job.id) || (isRunning && !state.collapsedTraces.has(job.id));
    detailRec.traceBox.dataset.running = String(isRunning);
    detailRec.traceToggle.setAttribute('aria-expanded', String(isOpen));
    detailRec.traceSteps.hidden = !isOpen;
    const summaryText =
      isRunning && steps.length > 0
        ? tr.traceRunning(steps[0].label, steps.length)
        : isRunning
          ? tr.liveWaiting
          : tr.traceSummary(toolTotal, files.length);
    const filesOpen = state.expandedFiles.has(job.id);
    const nextSig = JSON.stringify([
      isRunning,
      isOpen,
      filesOpen,
      summaryText,
      steps,
      toolTotal,
      files.length,
      state.lang,
    ]);
    if (detailRec.traceSig === nextSig) return;
    detailRec.traceSig = nextSig;

    detailRec.traceLabel.textContent = summaryText;
    detailRec.traceCaret.textContent = isOpen ? '▴' : '▾';
    detailRec.traceMeta.textContent =
      files.length > 0 ? `${tr.traceFilesCount(files.length)} ${filesOpen ? '▴' : '▾'}` : '';
    detailRec.traceMeta.setAttribute('aria-expanded', String(filesOpen));
    detailRec.traceMeta.hidden = files.length === 0;
    detailRec.traceSteps.textContent = '';
    if (steps.length === 0) {
      detailRec.traceSteps.appendChild(el('div', 'braid-trace-step', tr.liveWaiting));
    } else {
      const shown = steps.slice(0, 6);
      for (const step of shown) {
        const row = el('div', 'braid-trace-step');
        row.appendChild(el('span', 'braid-trace-step-label braid-mono', step.label));
        if (step.count > 1) {
          row.appendChild(el('span', 'braid-trace-step-count braid-mono', `×${step.count}`));
        }
        detailRec.traceSteps.appendChild(row);
      }
      if (steps.length > shown.length) {
        detailRec.traceSteps.appendChild(
          el('div', 'braid-trace-step is-more', tr.traceMoreSteps(steps.length - shown.length))
        );
      }
    }
  }

  function createDetailRecord(jobId) {
    const wrap = el('div', 'braid-task-detail');

    const qaStack = el('div', 'braid-qa-stack');
    const queryCard = ctx.createQaCardRecord('query', jobId, `${jobId}:q`, false);

    const traceBox = el('div', 'braid-trace-box');
    traceBox.hidden = true;
    const traceHead = el('div', 'braid-trace-head');
    const traceToggle = el('button', 'braid-trace-toggle');
    traceToggle.type = 'button';
    const traceSummary = el('span', 'braid-trace-summary');
    const traceDot = el('span', 'braid-trace-dot');
    const traceLabel = el('span', '');
    traceSummary.append(traceDot, traceLabel);
    const traceCaret = el('span', 'braid-trace-caret', '▾');
    traceToggle.append(traceSummary, traceCaret);
    const traceMeta = el('button', 'braid-trace-meta braid-mono');
    traceMeta.type = 'button';
    traceMeta.hidden = true;
    traceMeta.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (state.expandedFiles.has(jobId)) state.expandedFiles.delete(jobId);
      else state.expandedFiles.add(jobId);
      ctx.renderCardById(jobId);
    });
    traceHead.append(traceToggle, traceMeta);
    const traceSteps = el('div', 'braid-trace-steps');
    traceSteps.hidden = true;
    traceToggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      // aria-expanded is the rendered truth: a collapsed finished trace must open on the first click.
      const currentlyOpen =
        traceToggle.getAttribute('aria-expanded') === 'true' ||
        (traceBox.dataset.running === 'true' && !state.collapsedTraces.has(jobId));
      if (currentlyOpen) {
        state.expandedTraces.delete(jobId);
        state.collapsedTraces.add(jobId);
      } else {
        state.collapsedTraces.delete(jobId);
        state.expandedTraces.add(jobId);
      }
      ctx.renderCardById(jobId);
    });
    traceBox.append(traceHead, traceSteps);

    const filesList = el('div', 'braid-files-list');
    filesList.hidden = true;

    const replyCard = ctx.createQaCardRecord('reply', jobId, `${jobId}:r`, true);
    qaStack.append(queryCard.card, traceBox, filesList, replyCard.card);

    const footer = el('div', 'braid-continue-bar');
    const meta = el('div', 'braid-footer-meta');
    const footerActions = el('div', 'braid-footer-actions');

    const cancelBtn = el('button', 'braid-cancel-btn');
    cancelBtn.type = 'button';
    cancelBtn.hidden = true;
    cancelBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void ctx.handleCancel(jobId);
    });

    const delBtn = el('button', 'braid-footer-del-btn');
    delBtn.type = 'button';
    delBtn.hidden = !(adapter && typeof adapter.deleteJobs === 'function');

    const inspectBtn = el('button', 'braid-footer-inspect-btn');
    inspectBtn.type = 'button';

    const contBtn = el('button', 'braid-continue-btn');
    contBtn.type = 'button';

    const detailRec = {
      wrap,
      queryCard,
      traceBox,
      traceToggle,
      traceLabel,
      traceMeta,
      traceCaret,
      traceSteps,
      replyCard,
      filesList,
      meta,
      cancelBtn,
      delBtn,
      inspectBtn,
      contBtn,
      traceSig: '',
      filesSig: '',
      metaSig: '',
      cancelSig: '',
      delSig: '',
      contSig: '',
      contDraft: '',
      contKey: '',
      jobRef: null,
    };

    delBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (detailRec.jobRef) ctx.requestDeleteJob(detailRec.jobRef);
    });

    inspectBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!detailRec.jobRef) return;
      openInspector({
        job: detailRec.jobRef,
        detail: state.details.get(detailRec.jobRef.id) || null,
        adapter,
        resolveJob: (id) => state.jobs.find((j) => j.id === id) || null,
        getLang: () => state.lang,
        getEnabledAgents: () => state.enabledAgents,
        getParentTitle: (j) => findParentSessionTitleForJob(state.sessionTree, j, t()),
        onDeleted: () => void ctx.refresh({ force: true }),
        onChanged: () => void ctx.refresh({ force: true }),
      });
    });

    contBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void ctx.triggerDraftOrCopy(detailRec.contDraft, detailRec.contKey);
    });

    footerActions.append(cancelBtn, delBtn, inspectBtn, contBtn);
    footer.append(meta, footerActions);
    wrap.append(qaStack, footer);
    return detailRec;
  }

  function updateDetailRecord(detailRec, job) {
    const tr = t();
    detailRec.jobRef = job;
    const detail = state.details.get(job.id);
    const isRunning = job.status === 'running';

    updateTraceBox(detailRec, job, detail);

    const qText = (detail && detail.prompt) || job.prompt_preview || job.id;
    const liveText =
      (detail && detail.timeline && detail.timeline.streaming_text) ||
      (detail && detail.progress && detail.progress.latest_text) ||
      job.latest_text ||
      '';
    const rText = isRunning
      ? liveText || tr.noReplyYet
      : (detail && detail.result_text) ||
        liveText ||
        (detail && detail.log_tail) ||
        (state.detailLoading.has(job.id) ? tr.loadingDetail : tr.noReplyYet);

    const targetId = job.target || 'agy';

    ctx.updateQaCardRecord(detailRec.queryCard, qText, {
      label: formatDelegatorLabel(job, tr),
      hasEnvelope: Boolean(detail && detail.has_envelope),
      envelope: (detail && detail.envelope) || '',
      truncated: Boolean(detail && detail.prompt_truncated),
      isFull: Boolean(detail && detail.full),
    });

    ctx.updateQaCardRecord(detailRec.replyCard, rText, {
      targetId,
      label: `${targetId} · ${formatJobModelTag(job)}`,
      truncated: Boolean(detail && detail.result_truncated),
      isFull: Boolean(detail && detail.full),
    });

    const files =
      (detail && detail.progress && detail.progress.touched_files) || job.touched_files || [];
    const visibleFiles = files.slice(0, 12);
    const filesOpen = state.expandedFiles.has(job.id);
    detailRec.filesList.hidden = visibleFiles.length === 0 || !filesOpen;
    if (visibleFiles.length > 0 && filesOpen) {
      const nextFilesSig = JSON.stringify([visibleFiles, state.workspace]);
      if (detailRec.filesSig !== nextFilesSig) {
        detailRec.filesSig = nextFilesSig;
        detailRec.filesList.textContent = '';
        for (const f of visibleFiles) {
          const pill = el(
            'span',
            'braid-file-pill braid-mono',
            formatShortFilePath(f, state.workspace)
          );
          pill.title = String(f);
          detailRec.filesList.appendChild(pill);
        }
      }
    }

    const nextMetaSig = JSON.stringify([
      job.id,
      job.flow_id || '',
      job.flow_stage || '',
      job.target || '',
      job.conversation_id || '',
    ]);
    if (detailRec.metaSig !== nextMetaSig) {
      detailRec.metaSig = nextMetaSig;
      detailRec.meta.textContent = '';
      detailRec.meta.appendChild(el('span', 'braid-meta-chip braid-mono', job.id));
      if (job.flow_id && job.target !== 'flow') {
        const flowChip = el('span', 'braid-meta-chip braid-mono', job.flow_id);
        flowChip.title = `Flow: ${job.flow_id}${job.flow_stage ? ` · ${job.flow_stage}` : ''}`;
        detailRec.meta.appendChild(flowChip);
      }
      if (job.conversation_id) {
        const convChip = el('span', 'braid-meta-chip braid-mono', job.conversation_id);
        convChip.title = `Session: ${job.conversation_id}`;
        detailRec.meta.appendChild(convChip);
      }
    }

    detailRec.cancelBtn.hidden = !isRunning;
    if (isRunning) {
      const isCanceling = state.canceling.has(job.id);
      const cancelLabel = isCanceling ? tr.cancelingBtn : tr.cancelBtn;
      const nextCancelSig = `${isCanceling}:${cancelLabel}`;
      if (detailRec.cancelSig !== nextCancelSig) {
        detailRec.cancelSig = nextCancelSig;
        detailRec.cancelBtn.disabled = isCanceling;
        detailRec.cancelBtn.textContent = cancelLabel;
      }
    }

    if (adapter && typeof adapter.deleteJobs === 'function') {
      const isDeleting = state.deletingIds.has(job.id);
      const isConfirm = state.deleteConfirmId === job.id;
      const delLabel = isDeleting
        ? tr.deletingBtn
        : isConfirm
          ? tr.deleteConfirmInline
          : tr.deleteBtn;
      const nextDelSig = `${isDeleting}:${isConfirm}:${delLabel}`;
      if (detailRec.delSig !== nextDelSig) {
        detailRec.delSig = nextDelSig;
        detailRec.delBtn.disabled = isDeleting;
        detailRec.delBtn.textContent = delLabel;
      }
    }

    const canInsert = Boolean(adapter && typeof adapter.prefillInput === 'function');
    const isFlowJob = job.target === 'flow';
    const contKey = `${isFlowJob ? 'trace' : 'cont'}:${job.id}`;
    const contCopied = state.copiedKeys.has(contKey);
    const contDraft = isFlowJob
      ? canInsert
        ? `/braid-flow Inspect trace for ${job.id} `
        : `braid flow trace ${job.id} --markdown`
      : canInsert
        ? `/braid-${job.target || 'agy'} Continue task ${job.id}: `
        : `braid continue --id ${job.id} --prompt "..."`;
    detailRec.inspectBtn.textContent = `⤢ ${tr.inspectBtn}`;
    detailRec.inspectBtn.title = tr.inspectTip;
    const contLabel = isFlowJob
      ? canInsert
        ? tr.traceInsert
        : tr.traceCopy
      : canInsert
        ? tr.continueInsert
        : tr.continueCopy;
    const doneLabel = canInsert ? tr.insertedInline : tr.copiedInline;
    detailRec.contKey = contKey;
    detailRec.contDraft = contDraft;
    const nextContSig = JSON.stringify([contCopied, contLabel, doneLabel, contDraft]);
    if (detailRec.contSig !== nextContSig) {
      detailRec.contSig = nextContSig;
      detailRec.contBtn.dataset.copied = String(contCopied);
      detailRec.contBtn.title = contDraft;
      detailRec.contBtn.textContent = '';
      if (contCopied) {
        detailRec.contBtn.append(svgNode(CHECK_INLINE_SVG), el('span', '', doneLabel));
      } else {
        detailRec.contBtn.appendChild(el('span', '', `${contLabel} ↗`));
      }
    }
  }

  return { updateTraceBox, createDetailRecord, updateDetailRecord };
}
