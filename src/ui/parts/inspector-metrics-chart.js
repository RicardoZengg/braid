/* Inspector metrics sparkline: one 220×56 SVG from Wave 3 step telemetry, theme tokens only. */
/* global metricCompact */

const SPARK_BOX_W = 220;
const SPARK_BOX_H = 56;
const SPARK_PAD = 4;
const SPARK_MAX_STEPS = 24;

function sparkNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sparkX(ratio) {
  const width = SPARK_BOX_W - SPARK_PAD * 2;
  return Math.round((SPARK_PAD + ratio * width) * 10) / 10;
}

function sparkY(value, top) {
  const height = SPARK_BOX_H - SPARK_PAD * 2;
  const safe = Math.max(0, Math.min(value, top));
  return Math.round((SPARK_BOX_H - SPARK_PAD - (safe / top) * height) * 10) / 10;
}

/** `[[x, y], …]` inside the box: steps without a value are skipped, never guessed as zero. */
function sparkSeries(rows, pick, scale) {
  const top = scale > 0 ? scale : 1;
  const span = rows.length > 1 ? rows.length - 1 : 1;
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const value = sparkNumber(pick(rows[i]));
    if (value === null) continue;
    out.push([sparkX(i / span), sparkY(value, top)]);
  }
  return out;
}

function sparkPointsAttr(points) {
  return points.map(([x, y]) => `${x},${y}`).join(' ');
}

function sparkAreaPoints(points) {
  const base = SPARK_BOX_H - SPARK_PAD;
  const first = points[0];
  const last = points[points.length - 1];
  return `${sparkPointsAttr(points)} ${last[0]},${base} ${first[0]},${base}`;
}

function sparkEndDot(points, tone) {
  const last = points[points.length - 1];
  if (!last) return '';
  return `<circle class="braid-spark-dot" cx="${last[0]}" cy="${last[1]}" r="2" fill="${tone}"></circle>`;
}

function sparkAverageTps(speed, tps) {
  const native = sparkNumber(speed && speed.avg_tps);
  if (native !== null) return native;
  return tps.reduce((sum, n) => sum + n, 0) / tps.length;
}

function sparkMarkup(primary, cache, avg, scale) {
  const parts = [
    `<polygon class="braid-spark-area" points="${sparkAreaPoints(primary)}" ` +
      `fill="var(--braid-accent)" fill-opacity="0.14"></polygon>`,
  ];
  if (avg !== null) {
    const y = sparkY(avg, scale);
    parts.push(
      `<line class="braid-spark-avg" x1="${SPARK_PAD}" x2="${SPARK_BOX_W - SPARK_PAD}" ` +
        `y1="${y}" y2="${y}" stroke="var(--braid-muted)" stroke-dasharray="3 3" ` +
        `stroke-width="1"></line>`
    );
  }
  parts.push(
    `<polyline class="braid-spark-line" points="${sparkPointsAttr(primary)}" fill="none" ` +
      `stroke="var(--braid-accent)" stroke-width="1.6" stroke-linecap="round" ` +
      `stroke-linejoin="round"></polyline>`
  );
  if (cache.length > 1) {
    parts.push(
      `<polyline class="braid-spark-cache" points="${sparkPointsAttr(cache)}" fill="none" ` +
        `stroke="var(--braid-green)" stroke-width="1.2" stroke-linecap="round" ` +
        `stroke-linejoin="round"></polyline>`
    );
  }
  parts.push(sparkEndDot(primary, 'var(--braid-accent)'));
  parts.push(sparkEndDot(cache, 'var(--braid-green)'));
  return parts.join('');
}

function sparkLastChip(tr, rows) {
  const last = rows[rows.length - 1] || {};
  const output = sparkNumber(last.output_tokens);
  if (output === null) return null;
  const chip = el('div', 'braid-spark-last braid-mono');
  chip.appendChild(
    el('span', 'braid-spark-last-out', `${tr.insUsageOut} ${metricCompact(output)}`)
  );
  const ttft = sparkNumber(last.ttft_ms);
  if (ttft !== null && ttft > 0) {
    const text = ttft >= 1000 ? `${(ttft / 1000).toFixed(1)}s` : `${Math.round(ttft)}ms`;
    chip.appendChild(el('span', 'braid-spark-ttft', `TTFT ${text}`));
  }
  return chip;
}

/**
 * Dual-curve sparkline: throughput (or the output-token fallback for timestamp-less historical
 * runs) on the accent curve, the cache-hit percentage on the green curve.
 */
function renderMetricsSparkline(tr, stepMetrics, speed) {
  if (!Array.isArray(stepMetrics) || stepMetrics.length < 2) return null;
  const rows = stepMetrics.slice(-SPARK_MAX_STEPS);
  const tps = rows
    .map((row) => sparkNumber(row && row.tok_per_s))
    .filter((n) => n !== null && n > 0);
  const speedMode = tps.length >= 2;
  const scale = speedMode
    ? Math.max(...tps)
    : Math.max(0, ...rows.map((row) => sparkNumber(row && row.output_tokens) || 0));
  const primary = sparkSeries(
    rows,
    (row) => (row ? (speedMode ? row.tok_per_s : row.output_tokens) : null),
    scale
  );
  if (primary.length < 2) return null;
  const cache = sparkSeries(rows, (row) => (row ? row.cache_hit_pct : null), 100);
  const avg = speedMode ? sparkAverageTps(speed, tps) : null;
  const card = el('div', 'braid-spark-card');
  card.setAttribute('data-spark-mode', speedMode ? 'speed' : 'output');
  card.setAttribute('data-spark-points', String(rows.length));
  card.setAttribute('data-spark-cache', String(cache.length));
  const title = speedMode
    ? cache.length > 0
      ? tr.metricsSparkDual
      : tr.metricsSparkSpeed
    : tr.metricsSparkOutput;
  const head = el('div', 'braid-spark-head');
  head.appendChild(el('span', 'braid-spark-title', title));
  head.appendChild(
    el(
      'span',
      'braid-spark-meta braid-mono',
      speedMode
        ? tr.metricsSparkMeta(rows.length, Math.round(avg * 10) / 10)
        : tr.metricsSparkSteps(rows.length)
    )
  );
  card.appendChild(head);
  const plot = el('span', 'braid-spark-plot');
  plot.innerHTML =
    `<svg viewBox="0 0 ${SPARK_BOX_W} ${SPARK_BOX_H}" class="braid-spark-svg" ` +
    `aria-hidden="true">${sparkMarkup(primary, cache, avg, scale)}</svg>`;
  card.appendChild(plot);
  const legend = el('div', 'braid-spark-legend');
  const legendLabel = speedMode ? tr.metricsSparkLegendSpeed : tr.metricsSparkLegendOutput;
  legend.appendChild(el('span', 'braid-spark-legend-item is-primary', legendLabel));
  if (cache.length > 0) {
    legend.appendChild(el('span', 'braid-spark-legend-item is-cache', tr.metricsSparkLegendCache));
  }
  card.appendChild(legend);
  const chip = sparkLastChip(tr, rows);
  if (chip) card.appendChild(chip);
  return card;
}
