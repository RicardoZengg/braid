/* Inspector trace + flow tabs: activity rows, burst groups and the stage waterfall. */
function createInspectorTrace(ctx) {
  const { st, render, onSelectJobId } = ctx;

  function renderTraceTab(tr) {
    const wrap = el('div', 'braid-ins-trace');
    const timelineItems = resolveTimelineItems(st.detail);
    if (timelineItems.length > 0) {
      // Full normalized timeline (thinking + intermediate text + all tool calls) beats the
      // 5-activity progress.json cap.
      timelineItems.forEach((item, idx) => {
        if (item.kind === 'thinking') {
          wrap.appendChild(
            renderLiveThinkingBlock(item, tr, `tt${idx}`, st.liveOpenKeys, (key, open) => {
              if (open) st.liveOpenKeys.add(key);
              else st.liveOpenKeys.delete(key);
            })
          );
        } else if (item.kind === 'tool') wrap.appendChild(renderLiveToolRow(item, tr));
        else if (item.kind === 'text') {
          wrap.appendChild(el('div', 'braid-trace-row is-step', item.text || ''));
        } else if (item.kind === 'error') {
          wrap.appendChild(el('div', 'braid-live-error', item.text || ''));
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
      wrap.appendChild(el('div', 'braid-ins-muted', tr.insTraceEmpty));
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

  function renderFlowWaterfallTab(tr) {
    const wrap = el('div', 'braid-wf');
    const approval = ctx.renderApprovalBanner(tr);
    if (approval) wrap.appendChild(approval);
    const trace = st.detail && st.detail.flow_trace;
    const wf = (st.detail && st.detail.workflow) || (st.job && st.job.workflow) || null;
    if ((!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) && !wf) {
      wrap.appendChild(el('div', 'braid-ins-muted', tr.insTraceEmpty));
      return wrap;
    }
    if (wf && Array.isArray(wf.stages) && wf.stages.length > 0) {
      const stageList = el('div', 'braid-wf-stages');
      const tasksMap = (wf.tasks && typeof wf.tasks === 'object' ? wf.tasks : {}) || {};
      for (const stage of wf.stages) {
        const sCard = el('div', `braid-wf-stage-card is-${stage.phase || 'pending'}`);
        const sHead = el('div', 'braid-wf-stage-head');
        sHead.appendChild(el('strong', '', stage.title || stage.key));
        sHead.appendChild(el('span', 'braid-pill-tag braid-mono', stage.phase || 'pending'));
        if (stage.requires_approval || stage.require_approval) {
          sHead.appendChild(
            el('span', 'braid-pill-tag', stage.approved_at ? '✓ approved' : '⏸ approval gate')
          );
        }
        sCard.appendChild(sHead);
        const taskEntries = Object.entries(tasksMap).filter(
          ([slot]) => slot.startsWith(`${stage.key}/`) || slot.startsWith(`${stage.key}:`)
        );
        if (taskEntries.length > 0) {
          const tList = el('div', 'braid-wf-task-list');
          for (const [slot, tInfo] of taskEntries) {
            const tKey = slot.slice(stage.key.length + 1);
            const tRow = el('div', `braid-wf-task-row${tInfo.job_id ? ' is-clickable' : ''}`);
            if (tInfo.target) tRow.appendChild(brandIcon(tInfo.target, 14));
            tRow.appendChild(el('span', 'braid-wf-stage', tKey));
            tRow.appendChild(el('span', 'braid-pill-tag braid-mono', tInfo.phase || 'pending'));
            if (tInfo.error) tRow.appendChild(el('span', 'braid-ins-muted', String(tInfo.error)));
            if (tInfo.job_id && typeof onSelectJobId === 'function') {
              tRow.addEventListener('click', () => onSelectJobId(tInfo.job_id));
            }
            tList.appendChild(tRow);
          }
          sCard.appendChild(tList);
        }
        stageList.appendChild(sCard);
      }
      wrap.appendChild(stageList);
    }
    if (trace && Array.isArray(trace.steps) && trace.steps.length > 0) {
      const hdr = el('div', 'braid-wf-hdr');
      hdr.appendChild(el('strong', '', `${tr.flowTabWaterfall} · ${trace.flow_name || 'flow'}`));
      hdr.appendChild(
        el(
          'span',
          'braid-ins-muted braid-mono',
          tr.flowTotalTime(formatClockDuration(trace.total_ms))
        )
      );
      wrap.appendChild(hdr);
      const total = Math.max(1, Number(trace.total_ms) || 1);
      for (const step of trace.steps) {
        const row = el('div', `braid-wf-row${step.job_id ? ' is-clickable' : ''}`);
        const meta = el('div', 'braid-wf-meta');
        if (step.target) meta.appendChild(brandIcon(step.target, 14));
        meta.appendChild(el('span', 'braid-wf-stage', step.stage || 'step'));
        if (step.role) meta.appendChild(el('span', 'braid-ins-muted', step.role));
        row.appendChild(meta);

        const track = el('div', 'braid-wf-track');
        const leftPct = Math.min(96, Math.max(0, ((Number(step.offset_ms) || 0) / total) * 100));
        const widthPct = Math.min(
          100 - leftPct,
          Math.max(2, ((Number(step.duration_ms) || 0) / total) * 100)
        );
        const stCls =
          step.status === 'done' ? 'is-ok' : step.status === 'running' ? 'is-run' : 'is-err';
        const bar = el('div', `braid-wf-bar ${stCls}`);
        bar.style.left = `${leftPct.toFixed(1)}%`;
        bar.style.width = `${widthPct.toFixed(1)}%`;
        track.appendChild(bar);
        row.appendChild(track);
        row.appendChild(
          el('span', 'braid-wf-dur braid-mono', formatClockDuration(step.duration_ms))
        );
        if (step.job_id && typeof onSelectJobId === 'function') {
          row.addEventListener('click', () => onSelectJobId(step.job_id));
        }
        wrap.appendChild(row);
      }
    }
    return wrap;
  }

  return { renderTraceTab, renderFlowWaterfallTab };
}
