/* Inspector dual-capsule metrics: one open popover, Powertools-clear rows, no raw colors. */
/* global renderMetricsSparkline */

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
  if (o.title) pill.title = o.title;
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

/**
 * Cached / uncached / free split: Wave 3's official numbers win, and the legacy `usage.cached`
 * estimate only fills in when the backend omitted them.
 */
function metricContextParts(ctxWin, cachedRaw) {
  const used = Math.max(0, Number(ctxWin.used_tokens) || 0);
  const limit = Math.max(0, Number(ctxWin.limit_tokens) || 0);
  const officialCached = Number(ctxWin.cached_tokens);
  const officialUncached = Number(ctxWin.uncached_tokens);
  const cached = Math.max(
    0,
    Math.min(used, Number.isFinite(officialCached) ? officialCached : Number(cachedRaw) || 0)
  );
  const uncached = Math.max(
    0,
    Math.min(used - cached, Number.isFinite(officialUncached) ? officialUncached : used - cached)
  );
  return { used, limit, cached, uncached, free: Math.max(0, limit - used) };
}

/** One bar plus its dot rows from one series, so the bar and the percentages never disagree. */
function metricSplit(rows, total) {
  const bar = el('div', 'braid-metric-bar');
  const out = [bar];
  for (const row of rows) {
    const seg = el('span', `braid-metric-bar-${row.tone}`);
    seg.style.width = `${total > 0 ? Math.round((row.tokens / total) * 100) : 0}%`;
    bar.appendChild(seg);
    const kv = el('div', 'braid-ins-kv');
    kv.setAttribute('data-usage', row.tone);
    const key = el('span', 'braid-ins-k');
    key.appendChild(metricDot(row.tone));
    key.appendChild(el('span', '', row.label));
    kv.appendChild(key);
    const value = `${metricCompact(row.tokens)} · ${metricPercentText(row.tokens, total)}`;
    kv.appendChild(el('span', 'braid-ins-v braid-mono', value));
    out.push(kv);
  }
  return out;
}

/** AGY's official DB already splits the prompt; every other harness gets the cached estimate. */
function metricContextRows(tr, ctxWin, cachedRaw) {
  const limit = Math.max(0, Number(ctxWin.limit_tokens) || 0);
  const cats = Array.isArray(ctxWin.categories)
    ? ctxWin.categories.filter((cat) => cat && Number.isFinite(Number(cat.tokens)))
    : [];
  if (cats.length === 0) {
    const split = metricContextParts(ctxWin, cachedRaw);
    return {
      total: split.cached + split.uncached + split.free,
      rows: [
        { tone: 'cached', label: tr.insUsageCache, tokens: split.cached },
        { tone: 'uncached', label: tr.metricsUncachedInput, tokens: split.uncached },
        { tone: 'free', label: tr.metricsFree, tokens: split.free },
      ],
    };
  }
  const rows = cats.map((cat, i) => ({
    tone: `cat-${i % 6}`,
    label: String(cat.label || ''),
    tokens: Math.max(0, Number(cat.tokens) || 0),
  }));
  const used = rows.reduce((sum, cat) => sum + cat.tokens, 0);
  const free = Math.max(0, limit - (used > 0 ? used : Number(ctxWin.used_tokens) || 0));
  rows.push({ tone: 'free', label: tr.metricsFree, tokens: free });
  return { total: used + free, rows };
}

function metricContextPopover(tr, ctxWin, opts) {
  const o = opts || {};
  const pop = el('div', 'braid-metric-popover');
  pop.id = 'braid-metric-pop-context';
  pop.setAttribute('data-metric-popover', 'context');
  const used = Math.max(0, Number(ctxWin.used_tokens) || 0);
  const limit = Math.max(0, Number(ctxWin.limit_tokens) || 0);
  const head = el('div', 'braid-metric-head');
  head.appendChild(el('span', '', tr.ctxWatermarkTitle));
  const ratio = `${metricPercentText(used, limit)} · ${metricCompact(used)} / ${metricCompact(limit)}`;
  head.appendChild(el('span', 'braid-metric-pct braid-mono', ratio));
  pop.appendChild(head);
  const { total, rows } = metricContextRows(tr, ctxWin, o.cached);
  for (const node of metricSplit(rows, total)) pop.appendChild(node);
  if (ctxWin.suggest_handoff && typeof o.onHandoff === 'function') {
    const foot = el('div', 'braid-metric-foot');
    foot.appendChild(el('div', 'braid-metric-foot-hint', tr.ctxWatermarkHandoffHint));
    const btn = el('button', 'braid-ins-link-btn', tr.ctxWatermarkHandoffBtn);
    btn.type = 'button';
    btn.setAttribute('data-action', 'context-handoff');
    btn.addEventListener('click', o.onHandoff);
    foot.appendChild(btn);
    pop.appendChild(foot);
  }
  return pop;
}

/** Wave 3's `usage_stats` wins; legacy records only carry the raw provider usage blob. */
function metricUsageTotals(usageStats, usage) {
  const stats = usageStats && typeof usageStats === 'object' ? usageStats : null;
  const pick = (key, statKey) =>
    Math.max(0, Number((stats ? stats[statKey] : usage && usage[key]) || 0));
  const input = pick('input', 'input_tokens');
  const output = pick('output', 'output_tokens');
  const cached = pick('cached', 'cached_tokens');
  if (stats) {
    const raw = Math.round(Number(stats.cache_hit_pct));
    const hit = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : null;
    return {
      output,
      cached,
      uncached: Math.max(0, Number(stats.uncached_tokens) || 0),
      total: Math.max(0, Number(stats.total_tokens) || 0),
      cacheHitPct: hit,
    };
  }
  // OpenAI reports an exclusive input count; every other harness folds the cache into it.
  const uncached = cached <= input ? Math.max(0, input - cached) : input;
  const hit = cached > 0 ? Math.round((cached / (uncached + cached)) * 100) : null;
  return { output, cached, uncached, total: uncached + cached + output, cacheHitPct: hit };
}

function metricTps(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(n >= 100 ? Math.round(n) : Math.round(n * 10) / 10);
}

function metricCost(tr, cost, kind) {
  const estimated = kind === 'estimated';
  if (!(cost > 0)) return { cost: '—', costTitle: null };
  const text = `${estimated ? '≈' : ''}$${cost.toFixed(cost < 0.01 ? 4 : 2)}`;
  return { cost: text, costTitle: estimated ? tr.metricsCostEstimated : tr.metricsCostNative };
}

function metricTiming(telemetry, totals, elapsedMs) {
  const timing = (telemetry && telemetry.timing_ms) || {};
  const toolMs = Number(timing.tool_ms) > 0 ? Number(timing.tool_ms) : totals.toolMs;
  const samples = Number(timing.tool_samples) > 0 ? Number(timing.tool_samples) : totals.samples;
  const modelMs = Number(timing.model_ms) > 0 ? Number(timing.model_ms) : elapsedMs - toolMs;
  return { toolMs, samples, modelMs: Math.max(0, modelMs), ttftMs: Number(timing.ttft_ms) || 0 };
}

/** Turns, model, cumulative tokens, cost, speed, sparkline and cache hit: the visible rollup. */
function metricCoreRows(tr, data) {
  const out = [metricRow(tr.metricsTurnsSteps, `${data.turns} / ${data.steps}`, { tone: 'turns' })];
  const model = el('div', 'braid-ins-kv');
  model.appendChild(el('span', 'braid-ins-k', tr.insMetaModel));
  const name = el('span', 'braid-ins-v braid-mono', data.model);
  name.title = data.modelTitle;
  model.appendChild(name);
  out.push(model);
  const total = data.totals.total;
  const copy = total > 0 ? { copy: String(total), tr } : {};
  out.push(metricRow(tr.metricsTotalTokens, total > 0 ? metricCompact(total) : '—', copy));
  out.push(metricRow(tr.metricsCost, data.cost, { title: data.costTitle, tone: 'cost' }));
  for (const [label, key] of [
    [tr.metricsAvgSpeed, 'avg_tps'],
    [tr.metricsPeakSpeed, 'peak_tps'],
    [tr.metricsLatestSpeed, 'latest_tps'],
  ]) {
    const tps = metricTps(data.speed && data.speed[key]);
    if (tps !== null) out.push(metricRow(label, `${tps} tok/s`, { tone: 'speed' }));
  }
  const spark = renderMetricsSparkline(tr, data.stepMetrics, data.speed);
  if (spark) out.push(spark);
  const hit = data.totals.cacheHitPct;
  if (hit !== null) out.push(metricRow(tr.metricsCacheHit, `${hit}%`, { tone: 'hit' }));
  return out;
}

/** The folded "more statistics" block: per-turn token detail plus the multi-round roll-up. */
function metricMoreRows(tr, data) {
  const rows = [
    [tr.insUsageIn, metricCompact(data.totals.uncached)],
    [tr.insUsageCache, metricCompact(data.totals.cached)],
    [tr.insUsageOut, metricCompact(data.totals.output)],
  ];
  const thinking = data.thinkingTokens;
  if (thinking > 0) rows.push([tr.metricsThinkingTokens, metricCompact(thinking)]);
  rows.push([tr.insUsageSteps, String(data.steps)], [tr.liveThinkingLabel, String(data.thinking)]);
  const out = rows.map(([label, value]) => metricRow(label, value));
  const thread = data.threadUsage;
  if (!(thread && thread.turns > 1)) return out;
  const head = `${tr.threadBadge(thread.turns)} · ${metricCompact(thread.total_tokens)} tok`;
  const tail = formatClockDuration(thread.elapsed_ms);
  out.push(el('div', 'braid-metric-sep'), metricRow(tr.metricsThreadTotal, `${head} · ${tail}`));
  return out;
}

function metricTimingRows(tr, data) {
  const { modelMs, toolMs, samples, ttftMs } = data.timing;
  const rows = [];
  if (modelMs > 0) rows.push([tr.metricsModelTime, formatClockDuration(modelMs), 'model-time']);
  if (samples > 0) rows.push([tr.metricsToolShare, formatClockDuration(toolMs), 'tool-share']);
  if (ttftMs > 0) {
    const text = ttftMs >= 1000 ? `${(ttftMs / 1000).toFixed(1)}s` : `${Math.round(ttftMs)}ms`;
    rows.push([tr.metricsTtft, text, 'ttft']);
  }
  if (rows.length === 0) rows.push([tr.insMetaDuration, data.elapsed, 'elapsed']);
  return rows.map(([label, value, tone]) => metricRow(label, value, { tone }));
}

function metricStatsPill(tr, data) {
  const latest = data.running ? metricTps(data.speed && data.speed.latest_tps) : null;
  if (latest !== null) return `${latest} tok/s`;
  const hit = data.totals.cacheHitPct;
  if (data.totals.total > 0) {
    const total = metricCompact(data.totals.total);
    return hit === null ? `${total} tok` : `${total} · ${hit}%`;
  }
  if (data.steps > 0) return tr.metricsStepsPill(data.steps);
  return data.elapsed;
}

function metricMoreToggle(tr, st, rerender) {
  const open = Boolean(st.metricMoreOpen);
  const btn = el('button', 'braid-metric-more-btn');
  btn.type = 'button';
  btn.setAttribute('data-action', 'toggle-metrics-more');
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.appendChild(el('span', '', open ? tr.metricsLessStats : tr.metricsMoreStats));
  btn.appendChild(el('span', 'braid-metric-more-caret', open ? '▴' : '▾'));
  btn.addEventListener('click', () => {
    st.metricMoreOpen = !st.metricMoreOpen;
    rerender({ force: true });
  });
  return btn;
}

function metricStatsPopover(tr, st, data, rerender) {
  const pop = el('div', 'braid-metric-popover is-stats');
  pop.id = 'braid-metric-pop-stats';
  pop.setAttribute('data-metric-popover', 'stats');
  const head = el('div', 'braid-metric-head');
  head.appendChild(el('span', '', tr.insUsageTitle));
  if (data.totals.cacheHitPct !== null) {
    head.appendChild(el('span', 'braid-metric-pct braid-mono', `${data.totals.cacheHitPct}%`));
  }
  pop.appendChild(head);
  for (const node of metricCoreRows(tr, data)) pop.appendChild(node);
  pop.appendChild(metricMoreToggle(tr, st, rerender));
  if (st.metricMoreOpen) for (const node of metricMoreRows(tr, data)) pop.appendChild(node);
  pop.appendChild(el('div', 'braid-metric-sep'));
  for (const node of metricTimingRows(tr, data)) pop.appendChild(node);
  return pop;
}

function bindMetricDismiss(st, rerender) {
  if (st.metricDismissBound || typeof document === 'undefined') return;
  st.metricDismissBound = true;
  const close = () => {
    if (!st.metricPopover) return;
    st.metricPopover = null;
    rerender({ force: true });
  };
  const onMouseDown = (ev) => {
    const target = ev && ev.target;
    const inside = target && typeof target.closest === 'function';
    if (!inside || !target.closest('[data-metrics-row="true"]')) close();
  };
  const onKeyDown = (ev) => {
    if (ev && ev.key === 'Escape') close();
  };
  document.addEventListener('mousedown', onMouseDown);
  document.addEventListener('keydown', onKeyDown);
  st.metricClose = close;
  st.metricDismissCleanup = () => {
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    }
    st.metricDismissBound = false;
  };
}

/** One capsule plus its popover; `st.metricPopover` keeps one slot+kind open at a time. */
function metricAnchor(slot, kind, text, pillOpts, st, rerender, popover) {
  const anchor = el('div', 'braid-metrics-anchor');
  const key = `${slot}:${kind}`;
  const open = st.metricPopover === key;
  const onClick = () => {
    st.metricPopover = open ? null : key;
    rerender({ force: true });
  };
  anchor.appendChild(metricPill(kind, text, { ...pillOpts, active: open, onClick }));
  if (open) anchor.appendChild(popover());
  return anchor;
}

function renderInspectorMetrics(tr, st, opts) {
  if (!st || !st.job) return null;
  const o = opts || {};
  const rerender = typeof o.rerender === 'function' ? o.rerender : () => {};
  bindMetricDismiss(st, rerender);
  const jobData = (st.detail && st.detail.job) || st.job;
  const rawCtx = o.ctxWin === undefined ? resolveContextWindow(st.job, st.detail) : o.ctxWin;
  const ctxWin = rawCtx && Number(rawCtx.limit_tokens) > 0 ? rawCtx : null;
  const totals = metricTimelineTotals(st.detail);
  const steps = Number(o.steps) || totals.tools;
  const usage = o.usage === undefined ? extractUsageSummary(jobData) : o.usage;
  const usageStats = o.usageStats === undefined ? jobData.usage_stats || null : o.usageStats;
  const liveTelemetry = (st.detail && st.detail.timeline && st.detail.timeline.telemetry) || null;
  const telemetry = o.telemetry === undefined ? jobData.telemetry || liveTelemetry : o.telemetry;
  const threadUsage = o.threadUsage === undefined ? st.detail?.thread_usage || null : o.threadUsage;
  const elapsedMs = Number(st.job.elapsed_ms) || 0;
  const rawCost = Number(o.cost ?? usageStats?.cost_usd ?? st.job.native?.total_cost_usd);
  const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
  const costKind = (usageStats && usageStats.cost_kind) || null;
  const turns = st.detail?.thread_job_ids?.length || 1;
  const pct = ctxWin ? metricPercent(ctxWin.used_tokens, ctxWin.limit_tokens) : null;
  const high = Boolean(ctxWin && (ctxWin.suggest_handoff || (pct !== null && pct >= 80)));
  const slot = o.slot || 'default';
  const row = el('div', `braid-metrics-row${high ? ' is-high' : ''}`);
  row.setAttribute('data-metrics-row', 'true');
  if (ctxWin) {
    row.setAttribute('data-context-watermark', 'true');
    const used = metricCompact(ctxWin.used_tokens);
    const limit = metricCompact(ctxWin.limit_tokens);
    const pillText = `${pct === null ? '—' : `${pct}%`} · ${used}/${limit}`;
    const popover = () =>
      metricContextPopover(tr, ctxWin, { cached: usage && usage.cached, onHandoff: o.onHandoff });
    const pillOpts = { high, ringPct: pct, title: tr.ctxWatermarkTitle };
    row.appendChild(metricAnchor(slot, 'context', pillText, pillOpts, st, rerender, popover));
  }
  const statsData = {
    running: st.job.status === 'running',
    turns,
    steps,
    thinking: totals.thinking,
    thinkingTokens: Number(usageStats?.thinking_tokens || jobData.usage?.thinking_tokens) || 0,
    model: shortModelLabel(st.job.model, st.job.effort),
    modelTitle: `${st.job.model || 'default'}${st.job.effort ? ` · ${st.job.effort}` : ''}`,
    totals: metricUsageTotals(usageStats, usage),
    ...metricCost(tr, costUsd, costKind),
    elapsed: formatClockDuration(elapsedMs),
    timing: metricTiming(telemetry, totals, elapsedMs),
    speed: (telemetry && telemetry.speed) || null,
    stepMetrics: Array.isArray(telemetry && telemetry.step_metrics) ? telemetry.step_metrics : [],
    threadUsage,
  };
  const statsPopover = () => metricStatsPopover(tr, st, statsData, rerender);
  const statsPill = metricStatsPill(tr, statsData);
  row.appendChild(
    metricAnchor(slot, 'stats', statsPill, { title: tr.insUsageTitle }, st, rerender, statsPopover)
  );
  return row;
}
