/* Inspector dual-capsule metrics: one open popover, compact numbers, no raw colors. */
function metricCompact(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function metricPercent(part, whole) {
  const p = Number(part);
  const w = Number(whole);
  if (!Number.isFinite(p) || !Number.isFinite(w) || w <= 0 || p < 0) return null;
  return Math.max(0, Math.min(100, Math.round((p / w) * 100)));
}

function metricPercentText(part, whole) {
  const pct = metricPercent(part, whole);
  return pct === null ? '—' : `${pct}%`;
}

function metricDot(tone) {
  const dot = el('span', `braid-metric-dot is-${tone}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function metricRow(label, value, opts) {
  const o = opts || {};
  const row = el('div', 'braid-ins-kv');
  if (o.tone) row.setAttribute('data-usage', o.tone);
  row.appendChild(el('span', 'braid-ins-k', label));
  const node = el(o.copy ? 'button' : 'span', 'braid-ins-v braid-mono');
  node.textContent = String(value);
  node.title = o.title || String(value);
  if (o.copy) {
    node.type = 'button';
    node.classList.add('is-clickable');
    node.addEventListener('click', () => {
      void copyTextSafe(String(o.copy)).then((ok) => ok && showBraidToast(o.tr.copiedInline, 'ok'));
    });
  }
  row.appendChild(node);
  return row;
}

function metricCopy(tr, value) {
  return value === undefined || value === null ? null : { copy: value, tr };
}

function metricRing(pct, high) {
  const wrap = el('span', `braid-metric-ring${high ? ' is-high' : ''}`);
  const arc = pct === null ? 0 : pct;
  wrap.innerHTML =
    `<svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7" fill="none" ` +
    `stroke="currentColor" stroke-width="2" pathLength="100" stroke-dasharray="${arc} 100" ` +
    `stroke-linecap="round" transform="rotate(-90 9 9)"></circle></svg>`;
  return wrap;
}

function metricPill(kind, text, opts) {
  const o = opts || {};
  const pill = el('button', 'braid-meta-chip braid-metric-pill');
  pill.type = 'button';
  pill.setAttribute('data-metric-pill', kind);
  pill.setAttribute('aria-expanded', o.active ? 'true' : 'false');
  if (o.active) pill.setAttribute('aria-controls', `braid-metric-pop-${kind}`);
  if (o.high) pill.classList.add('is-high');
  if (o.ringPct !== undefined) pill.appendChild(metricRing(o.ringPct, o.high));
  if (text) pill.appendChild(el('span', 'braid-metric-text', text));
  pill.addEventListener('click', o.onClick);
  return pill;
}

function metricTimelineTotals(detail) {
  const timeline = (detail && detail.timeline) || {};
  const timing = timeline.timing_ms || {};
  return {
    tools: Number(timeline.total_tool_calls) || 0,
    thinking: Number(timeline.total_thinking) || 0,
    toolMs: Number(timing.tool_ms) || 0,
    samples: Number(timing.tool_samples) || 0,
  };
}

/** Ring, bar and kv rows share one cached / uncached / free split so every surface agrees. */
function metricContextParts(ctxWin, cachedRaw) {
  const used = Math.max(0, Number(ctxWin.used_tokens) || 0);
  const limit = Math.max(0, Number(ctxWin.limit_tokens) || 0);
  const cached = Math.max(0, Math.min(used, Number(cachedRaw) || 0));
  const uncached = Math.max(0, used - cached);
  const free = Math.max(0, limit - used);
  return { used, limit, cached, uncached, free };
}

function metricContextPopover(tr, ctxWin, opts) {
  const pop = el('div', 'braid-metric-popover');
  pop.id = 'braid-metric-pop-context';
  pop.setAttribute('data-metric-popover', 'context');
  const head = el('div', 'braid-metric-head');
  head.appendChild(el('span', '', tr.ctxWatermarkTitle));
  head.appendChild(
    el(
      'span',
      'braid-metric-pct braid-mono',
      metricPercentText(ctxWin.used_tokens, ctxWin.limit_tokens)
    )
  );
  pop.appendChild(head);
  const split = metricContextParts(ctxWin, opts.cached);
  const total = split.cached + split.uncached + split.free;
  const bar = el('div', 'braid-metric-bar');
  for (const [tone, value] of [
    ['cached', split.cached],
    ['uncached', split.uncached],
    ['free', split.free],
  ]) {
    const seg = el('span', `braid-metric-bar-${tone}`);
    seg.style.width = `${total > 0 ? Math.round((value / total) * 100) : 0}%`;
    bar.appendChild(seg);
  }
  pop.appendChild(bar);
  const rows = [
    ['cached', tr.insUsageCache],
    ['uncached', tr.metricsUncachedInput],
    ['free', tr.metricsFree],
  ];
  for (const [tone, label] of rows) {
    const row = el('div', 'braid-ins-kv');
    row.setAttribute('data-usage', tone);
    const key = el('span', 'braid-ins-k');
    key.appendChild(metricDot(tone));
    key.appendChild(el('span', '', label));
    row.appendChild(key);
    row.appendChild(
      el(
        'span',
        'braid-ins-v braid-mono',
        `${metricCompact(split[tone])} · ${metricPercentText(split[tone], total)}`
      )
    );
    pop.appendChild(row);
  }
  if (ctxWin.suggest_handoff && typeof opts.onHandoff === 'function') {
    const foot = el('div', 'braid-metric-foot');
    foot.appendChild(el('div', 'braid-metric-foot-hint', tr.ctxWatermarkHandoffHint));
    const btn = el('button', 'braid-ins-link-btn', tr.ctxWatermarkHandoffBtn);
    btn.type = 'button';
    btn.setAttribute('data-action', 'context-handoff');
    btn.addEventListener('click', opts.onHandoff);
    foot.appendChild(btn);
    pop.appendChild(foot);
  }
  return pop;
}

function metricStatsPopover(tr, st, data) {
  const pop = el('div', 'braid-metric-popover is-stats');
  pop.id = 'braid-metric-pop-stats';
  pop.setAttribute('data-metric-popover', 'stats');
  const head = el('div', 'braid-metric-head');
  head.appendChild(el('span', '', tr.insUsageTitle));
  head.appendChild(
    el('span', 'braid-metric-pct braid-mono', metricPercentText(data.cached, data.used))
  );
  pop.appendChild(head);
  const rows = [
    [tr.insMetaTurns, String(data.turns), null, 'turns'],
    [tr.insUsageSteps, String(data.steps), metricCopy(tr, data.steps || null), 'steps'],
    [tr.liveThinkingLabel, String(data.thinking), null, 'thinking'],
  ];
  for (const [label, value, copy, tone] of rows) {
    pop.appendChild(metricRow(label, value, { ...(copy || {}), tone }));
  }
  const model = el('div', 'braid-ins-kv');
  model.appendChild(el('span', 'braid-ins-k', tr.insMetaModel));
  const modelNode = el('span', 'braid-ins-v braid-mono', data.model);
  modelNode.title = data.modelTitle;
  model.appendChild(modelNode);
  pop.appendChild(model);
  const usageRows = [
    [tr.insUsageIn, data.input, 'input'],
    [tr.insUsageOut, data.output, 'output'],
    [tr.insUsageCache, data.cached, 'cached'],
    [tr.metricsCost, data.cost, 'cost'],
    [tr.insMetaDuration, data.elapsed, 'elapsed'],
  ];
  for (const [label, value, tone] of usageRows) {
    const text = value === null || value === undefined ? '—' : String(value);
    pop.appendChild(
      metricRow(label, text, {
        copy: value === null || value === undefined ? null : text,
        tr,
        tone,
      })
    );
  }
  if (data.samples > 0) {
    pop.appendChild(metricRow(tr.metricsToolShare, data.toolShare, { tone: 'tool-share' }));
  }
  return pop;
}

function metricStatsPill(tr, data) {
  if (data.steps > 0) return `${data.steps} · ${metricPercentText(data.cached, data.used)}`;
  if (data.input !== null || data.output !== null) {
    return `${metricCompact(data.input)}/${metricCompact(data.output)}`;
  }
  return data.elapsed === '—' ? '—' : data.elapsed;
}

function bindMetricDismiss(st, rerender) {
  if (st.metricDismissBound || typeof document === 'undefined') return;
  st.metricDismissBound = true;
  const close = () => {
    if (!st.metricPopover) return;
    st.metricPopover = null;
    rerender({ force: true });
  };
  document.addEventListener('mousedown', (ev) => {
    const target = ev && ev.target;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('[data-metrics-row="true"]')
    )
      return;
    close();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape') close();
  });
  st.metricClose = close;
}

function renderInspectorMetrics(tr, st, opts) {
  if (!st || !st.job) return null;
  const o = opts || {};
  const rerender = typeof o.rerender === 'function' ? o.rerender : () => {};
  bindMetricDismiss(st, rerender);
  const rawCtx = o.ctxWin === undefined ? resolveContextWindow(st.job, st.detail) : o.ctxWin;
  const ctxWin = rawCtx && Number(rawCtx.limit_tokens) > 0 ? rawCtx : null;
  const totals = metricTimelineTotals(st.detail);
  const steps = Number(o.steps) || totals.tools;
  const usage = o.usage === undefined ? extractUsageSummary(st.job) : o.usage;
  const input = usage && usage.input !== null ? Number(usage.input) : null;
  const output = usage && usage.output !== null ? Number(usage.output) : null;
  const cached = usage && usage.cached !== null ? Number(usage.cached) : null;
  const cost = Number(o.cost ?? st.job.native?.total_cost_usd ?? st.job.total_cost_usd) || 0;
  const elapsedMs = Number(st.job.elapsed_ms) || 0;
  const toolMs = totals.toolMs;
  const modelMs = elapsedMs > toolMs ? elapsedMs - toolMs : 0;
  const turns = Array.isArray(st.detail && st.detail.thread_job_ids)
    ? st.detail.thread_job_ids.length
    : 1;
  const pct = ctxWin ? metricPercent(ctxWin.used_tokens, ctxWin.limit_tokens) : null;
  const high = Boolean(ctxWin && (ctxWin.suggest_handoff || (pct !== null && pct >= 80)));
  const row = el('div', `braid-metrics-row${high ? ' is-high' : ''}`);
  row.setAttribute('data-metrics-row', 'true');
  if (ctxWin) row.setAttribute('data-context-watermark', 'true');
  if (ctxWin) {
    const anchor = el('div', 'braid-metrics-anchor');
    const open = st.metricPopover === 'context';
    const pillText = `${pct === null ? '—' : `${pct}%`} · ${metricCompact(ctxWin.used_tokens)}/${metricCompact(ctxWin.limit_tokens)}`;
    const pill = metricPill('context', pillText, {
      active: open,
      high,
      ringPct: pct,
      onClick: () => {
        st.metricPopover = open ? null : 'context';
        rerender({ force: true });
      },
    });
    pill.title = `${tr.ctxWatermarkTitle} · ${metricPercentText(ctxWin.used_tokens, ctxWin.limit_tokens)}`;
    anchor.appendChild(pill);
    if (open)
      anchor.appendChild(metricContextPopover(tr, ctxWin, { cached, onHandoff: o.onHandoff }));
    row.appendChild(anchor);
  }
  const statsData = {
    turns,
    steps,
    thinking: totals.thinking,
    model: shortModelLabel(st.job.model, st.job.effort),
    modelTitle: `${st.job.model || 'default'}${st.job.effort ? ` · ${st.job.effort}` : ''}`,
    input,
    output,
    cached,
    used: (input || 0) + (cached || 0),
    cost: cost > 0 ? `$${cost.toFixed(2)}` : '—',
    elapsed: formatClockDuration(elapsedMs),
    samples: totals.samples,
    toolShare: `${formatClockDuration(toolMs)} / ${formatClockDuration(modelMs)}`,
  };
  const statsAnchor = el('div', 'braid-metrics-anchor');
  const statsOpen = st.metricPopover === 'stats';
  const statsPill = metricPill('stats', metricStatsPill(tr, statsData), {
    active: statsOpen,
    onClick: () => {
      st.metricPopover = statsOpen ? null : 'stats';
      rerender({ force: true });
    },
  });
  statsPill.title = tr.insUsageTitle;
  statsAnchor.appendChild(statsPill);
  if (statsOpen) statsAnchor.appendChild(metricStatsPopover(tr, st, statsData));
  row.appendChild(statsAnchor);
  return row;
}
