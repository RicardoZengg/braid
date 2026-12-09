/* Inspector live timeline: read-burst folding, stable keys and the quiet Claude-style rows. */
function resolveTimelineItems(detail) {
  const tl = detail && detail.timeline;
  return tl && Array.isArray(tl.items) ? tl.items : [];
}

// Stable identity for a timeline row: tool calls keep their id, everything else its ordinal.
function timelineItemKey(item, idx) {
  const kind = (item && item.kind) || 'text';
  if (kind === 'tool' && item && item.id !== undefined && item.id !== null)
    return `tool:${item.id}`;
  return `${kind}:${idx}`;
}

// Changes only when the row's rendered content changes, so an unchanged row is never re-painted.
function timelineItemSig(item) {
  if (!item) return '';
  return [
    item.kind,
    item.status,
    item.tool,
    item.text,
    item.input_preview,
    item.output_preview,
    item.error ? 1 : 0,
  ]
    .map((part) => (part === undefined || part === null ? '' : String(part)))
    .join('\u0001');
}

function isReadOnlyToolItem(item) {
  if (!item || item.kind !== 'tool' || item.status !== 'done') return false;
  const family = liveToolFamily(item.tool);
  return family === 'read' || family === 'search';
}

/** Folds runs of >=2 finished read/search tools into one quiet, expandable burst row. */
function buildLiveEntries(items) {
  const list = Array.isArray(items) ? items : [];
  const out = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length >= 2) {
      out.push({
        key: `burst:${buffer[0].key}`,
        idx: buffer[0].idx,
        sig: buffer.map((entry) => entry.sig).join('\u0001'),
        item: { kind: 'burst', items: buffer.slice() },
      });
    } else if (buffer.length === 1) {
      out.push(buffer[0]);
    }
    buffer = [];
  };
  list.forEach((item, idx) => {
    const entry = { key: timelineItemKey(item, idx), idx, sig: timelineItemSig(item), item };
    if (isReadOnlyToolItem(item)) {
      buffer.push(entry);
      return;
    }
    flush();
    out.push(entry);
  });
  flush();
  return out;
}

function attachLiveToggle(box, key, liveState) {
  if (!key) return;
  box.dataset.liveKey = key;
  if (liveState && liveState.openKeys && liveState.openKeys.has(key)) box.open = true;
  if (liveState && typeof liveState.onToggle === 'function') {
    box.addEventListener('toggle', () => liveState.onToggle(key, box.open));
  }
}

function liveMark(status) {
  return status === 'error' ? '✗' : status === 'done' ? '✓' : '◌';
}

/** `动作 · 摘要`: verb, separator and the human chips on one hairline row. */
function appendLiveSummary(row, verb, chips) {
  row.appendChild(el('span', 'braid-live-tool-verb', verb || ''));
  const text = (chips || []).join(' ');
  if (!text) return;
  row.appendChild(el('span', 'braid-live-sep', '·'));
  row.appendChild(el('span', 'braid-live-chip braid-mono', text));
}

function renderLiveToolRow(item, tr, key, liveState) {
  const summary = summarizeToolActivity(item.tool, item.input_preview, tr);
  const box = el('details', `braid-live-tool is-${item.status || 'running'}`);
  attachLiveToggle(box, key, liveState);
  const row = el('summary', 'braid-live-tool-row');
  row.appendChild(el('span', 'braid-live-tool-mark braid-mono', liveMark(item.status)));
  appendLiveSummary(row, summary.verb, summary.chips);
  row.title =
    item.status === 'error'
      ? tr.liveToolError
      : item.status === 'done'
        ? tr.liveToolDone
        : tr.liveToolRunning;
  box.appendChild(row);

  const input = String(item.input_preview || '').trim();
  const output = String(item.output_preview || '').trim();
  if (input || output) {
    const raw = el('div', 'braid-live-tool-raw');
    if (input) raw.appendChild(el('pre', 'braid-live-tool-pre braid-mono', input));
    if (output) raw.appendChild(el('pre', 'braid-live-tool-pre is-output braid-mono', output));
    box.appendChild(raw);
  }
  return box;
}

function renderLiveBurstRow(item, tr, key, liveState) {
  const box = el('details', 'braid-live-burst');
  attachLiveToggle(box, key, liveState);
  const summary = el('summary', 'braid-live-burst-summary');
  summary.appendChild(
    el('span', 'braid-live-chip braid-mono', tr.liveBurstLine(item.items.length))
  );
  box.appendChild(summary);
  const list = el('div', 'braid-live-burst-list');
  for (const entry of item.items) {
    list.appendChild(renderLiveToolRow(entry.item, tr, entry.key, liveState));
  }
  box.appendChild(list);
  return box;
}

/** First line of a thought, clipped: the row stays one calm gray line until clicked. */
function thinkingPreview(text) {
  const firstLine = String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  return clipText(firstLine || '', 88);
}

function renderLiveThinkingBlock(item, tr, key, openKeys, onToggle) {
  const box = el('details', 'braid-live-thinking');
  box.dataset.liveKey = key;
  if (openKeys && openKeys.has(key)) box.open = true;
  const summary = el('summary', 'braid-live-thinking-summary');
  summary.appendChild(el('span', 'braid-live-thinking-label', tr.liveThinkingLabel));
  summary.appendChild(el('span', 'braid-live-sep', '·'));
  summary.appendChild(el('span', 'braid-live-thinking-peek', thinkingPreview(item.text)));
  box.appendChild(summary);
  box.appendChild(el('div', 'braid-live-thinking-text', item.text || ''));
  if (onToggle) box.addEventListener('toggle', () => onToggle(key, box.open));
  return box;
}

/** One row of the live stream; also used to patch a mounted row in place. */
function renderLiveTimelineEntry(entry, tr, liveState) {
  const item = entry && entry.item ? entry.item : entry;
  if (!item) return el('div', 'braid-ins-muted', '');
  const openKeys = liveState && liveState.openKeys;
  const onToggle = liveState && liveState.onToggle;
  if (item.kind === 'burst') return renderLiveBurstRow(item, tr, entry.key, liveState);
  if (item.kind === 'thinking') {
    return renderLiveThinkingBlock(item, tr, `t${entry.idx}`, openKeys, onToggle);
  }
  if (item.kind === 'text') {
    const md = el('div', 'braid-ins-md braid-live-text');
    md.appendChild(
      renderFormattedMarkdown(item.text || '', {
        copyLabel: tr.copyText,
        copiedLabel: tr.copiedInline,
      })
    );
    return md;
  }
  if (item.kind === 'tool') return renderLiveToolRow(item, tr, entry.key, liveState);
  if (item.kind === 'error') return el('div', 'braid-live-error', item.text || '');
  return el('div', 'braid-ins-muted', item.text || '');
}

/** Copies a freshly rendered row over a mounted one so its identity (and selection) survives. */
function adoptLiveEntryContent(node, fresh) {
  if (!node || !fresh) return node;
  node.className = fresh.className;
  node.title = fresh.title;
  if (fresh.dataset && fresh.dataset.liveKey) node.dataset.liveKey = fresh.dataset.liveKey;
  if (fresh.open) node.open = true;
  else if ('open' in node) node.open = false;
  for (const child of Array.prototype.slice.call(node.children || [])) node.removeChild(child);
  for (const child of Array.prototype.slice.call(fresh.children || [])) node.appendChild(child);
  return node;
}

/** `思考中 · 1m 5s` while running; the settled copy stays exactly as it was. */
function liveHeadStatusText(tr, isRunning, elapsedMs, liveLabel) {
  const dur = Number(elapsedMs) > 0 ? formatProcDuration(elapsedMs, tr) : '';
  if (isRunning && liveLabel) return tr.liveStateWithDuration(liveLabel, dur);
  return isRunning ? tr.liveProcRunning(dur) : tr.liveProcDone(dur);
}

function liveHeadStatsText(tr, timeline, touchedFiles) {
  const stats = resolveTimelineStats(timeline);
  return tr.liveProcStats(stats.thoughts, stats.tools, touchedFiles || 0);
}

/** One quiet claude.ai line: live state + elapsed, counts, heartbeat and a single chevron. */
function renderLiveHead(timeline, tr, isRunning, state) {
  const view = state || {};
  const head = el('summary', 'braid-live-head');
  head.appendChild(el('span', 'braid-live-head-dot'));
  const status = el('span', 'braid-live-head-status');
  status.appendChild(
    el(
      'span',
      'braid-live-head-status-label',
      liveHeadStatusText(tr, isRunning, view.elapsedMs, view.liveLabel)
    )
  );
  head.appendChild(status);
  const stats = el('span', 'braid-live-head-stats');
  stats.appendChild(
    el('span', 'braid-live-head-stats-label', liveHeadStatsText(tr, timeline, view.touchedFiles))
  );
  head.appendChild(stats);
  if (isRunning && view.heartbeatAgeSec !== null && view.heartbeatAgeSec !== undefined) {
    head.appendChild(buildHeartbeatChip(view.heartbeatAgeSec, tr));
  }
  head.appendChild(el('span', 'braid-live-chev', '›'));
  return head;
}

// The head ticks with the job clock without repainting the whole reply.
function syncLiveStreamHead(box, timeline, tr, isRunning, state) {
  if (!box || typeof box.querySelector !== 'function') return;
  const view = state || {};
  const status = box.querySelector('.braid-live-head-status-label');
  if (status) {
    status.textContent = liveHeadStatusText(tr, isRunning, view.elapsedMs, view.liveLabel);
  }
  const stats = box.querySelector('.braid-live-head-stats-label');
  if (stats) stats.textContent = liveHeadStatsText(tr, timeline, view.touchedFiles);
  const beat = box.querySelector('.braid-live-heartbeat-label');
  if (beat && isRunning) paintHeartbeatChip(beat, view.heartbeatAgeSec, tr);
}

function renderLiveStream(timeline, tr, isRunning, liveState) {
  const state = liveState || {};
  const box = el('details', `braid-live-stream${isRunning ? ' is-running' : ' is-done'}`);
  box.appendChild(renderLiveHead(timeline, tr, isRunning, state));
  const items = resolveTimelineItems({ timeline });
  const body = el('div', 'braid-live-stream-body');
  if (items.length === 0) {
    // A job that has only streamed plain text so far still has something to show.
    const streamingText = (timeline && timeline.streaming_text) || '';
    body.appendChild(el('div', 'braid-ins-muted', streamingText || tr.liveStreamEmpty));
  } else {
    patchKeyedChildren(body, buildLiveEntries(items), {
      getKey: (entry) => entry.key,
      create: (entry) => renderLiveTimelineEntry(entry, tr, state),
    });
  }
  box.appendChild(body);
  // Running jobs read open, settled jobs read closed; a manual toggle wins over both.
  box.open = typeof state.procOpen === 'boolean' ? state.procOpen : Boolean(isRunning);
  if (typeof state.onProcToggle === 'function') {
    box.addEventListener('toggle', () => state.onProcToggle(box.open));
  }
  return box;
}
