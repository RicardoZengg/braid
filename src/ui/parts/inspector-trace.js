/* Inspector trace tab: activity rows, burst groups and log tail. */
function createInspectorTrace(ctx) {
  const { st, render } = ctx;

  function renderTraceTab(tr) {
    const wrap = el('div', 'braid-ins-trace');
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

  return { renderTraceTab };
}
