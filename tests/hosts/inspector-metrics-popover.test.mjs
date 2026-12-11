// Slice 4A A3 + Wave 4: Powertools-clear dual metric capsules, category bars and the sparkline.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

const NOW = '2026-12-09T00:00:00Z';

function boardJob(over = {}) {
  return {
    id: 'job-1',
    target: 'dsh',
    status: 'running',
    model: 'deepseek-v4-flash',
    effort: 'low',
    caller_host: 'dsh',
    caller_session_id: 'sess-a',
    caller_session_title: 'Parent session',
    caller_match: true,
    prompt_preview: 'Stream a long task',
    started_at: NOW,
    last_event_at: NOW,
    elapsed_ms: 240_000,
    ...over,
  };
}

function makeAdapter(job, detailExtra = {}) {
  const detail = {
    ok: true,
    job_id: job.id,
    job,
    prompt: 'Stream a long task',
    result_text: 'Answer.',
    timeline: {
      items: [{ kind: 'thinking', text: 'planning' }],
      byte_offset: 10,
      total_tool_calls: 3,
      total_thinking: 2,
      timing_ms: { tool_ms: 4000, tool_samples: 3 },
    },
    progress: { activities: [], touched_files: [] },
    ...detailExtra,
  };
  return {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-a' }),
    fetchBoard: async () => ({
      workspace: '/repo/braid',
      caller_session_id: 'sess-a',
      jobs: [job],
    }),
    fetchDetail: async (id) => ({ ...detail, job_id: id, job }),
    fetchDiff: async () => ({ ok: true, is_git: false, files: [], diff: '' }),
    getSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
    listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    cancelJob: async () => ({ ok: true }),
  };
}

function mount(BraidBoard, container, job, detailExtra) {
  return BraidBoard.mountWorkbench(container, makeAdapter(job, detailExtra));
}

/** Open one capsule and return its popover; both rows share one open popover. */
async function openPopover(container, kind) {
  const row = container.querySelector('[data-metrics-row="true"]');
  row.querySelector(`[data-metric-pill="${kind}"]`).click();
  await flushMicrotasks();
  return container.querySelector(`[data-metric-popover="${kind}"]`);
}

test('dual metric pills split context and roll up efficiency', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        usage: { input_tokens: 120_000, output_tokens: 8_000, cached_tokens: 90_000 },
        native: { total_cost_usd: 0.42 },
        context_window: {
          used_tokens: 124_000,
          limit_tokens: 200_000,
          percent: 62,
          suggest_handoff: false,
        },
      })
    );
    await flushMicrotasks();
    const row = container.querySelector('[data-metrics-row="true"]');
    assert.ok(row, 'the capsule row replaces the flattened usage card');
    assert.equal(row.getAttribute('data-context-watermark'), 'true');
    assert.equal(row.querySelectorAll('[data-metric-pill]').length, 2);
    assert.match(collectText(row), /62% · 124\.0k\/200\.0k/u);
    assert.match(
      collectText(row),
      /128\.0k · 75%/u,
      'the stats pill carries tokens plus cache hit'
    );
    assert.equal(container.querySelector('[data-metric-popover]'), null);

    const context = await openPopover(container, 'context');
    assert.ok(context);
    assert.equal(
      container.querySelectorAll('[data-metric-popover="context"]').length,
      1,
      'clicking one capsule opens only its own slot, never both footer and aside'
    );
    assert.equal(container.querySelector('[data-metric-popover="stats"]'), null);
    assert.match(collectText(context), /62% · 124\.0k \/ 200\.0k/u);
    assert.match(collectText(context), /缓存读取/u);
    assert.match(collectText(context), /未缓存输入/u);
    assert.match(collectText(context), /剩余空间/u);
    assert.match(collectText(context), /90\.0k/u);
    assert.match(collectText(context), /34\.0k/u);

    const stats = await openPopover(container, 'stats');
    assert.ok(stats, 'the second capsule opens its rollup');
    assert.equal(
      container.querySelector('[data-metric-popover="context"]'),
      null,
      'only one is open'
    );
    assert.match(collectText(stats), /轮次 \/ 步数1 \/ 3/u);
    assert.match(collectText(stats), /累计 Token128\.0k/u);
    assert.match(collectText(stats), /API 参考费用\$0\.42/u);
    assert.match(collectText(stats), /缓存命中75%/u);
    assert.match(collectText(stats), /模型用时3:56/u);
    assert.match(collectText(stats), /工具耗时4s/u);
    assert.doesNotMatch(collectText(stats), /缓存读取/u, 'token detail folds into "more"');

    doc.emit('keydown', { key: 'Escape' });
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-metric-popover]'), null, 'Esc closes the popover');

    container.querySelector('[data-metric-pill="context"]').click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-metric-popover="context"]'));
    doc.emit('mousedown', { target: null });
    await flushMicrotasks();
    assert.equal(
      container.querySelector('[data-metric-popover]'),
      null,
      'clicking outside closes the popover'
    );
    assert.ok(container.querySelectorAll('[data-metrics-row="true"]').length >= 2);
    wb.destroy();
  });
});

test('a high context capsule offers the handoff action', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        status: 'done',
        finished_at: NOW,
        context_window: {
          used_tokens: 168_000,
          limit_tokens: 200_000,
          percent: 84,
          suggest_handoff: true,
        },
      })
    );
    await flushMicrotasks();
    const row = container.querySelector('[data-metrics-row="true"]');
    assert.equal(row.classList.contains('is-high'), true);
    const pop = await openPopover(container, 'context');
    assert.ok(pop);
    const handoff = pop.querySelector('[data-action="context-handoff"]');
    assert.ok(handoff, 'a high watermark offers the one-click handoff');
    handoff.click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-handoff-agent="codex"]'));
    wb.destroy();
  });
});

// The AGY session DB reports its own prompt categories: the popover must show that breakdown
// instead of estimating a cached / uncached split the backend never measured.
test('an AGY official category breakdown renders its multi-segment bar and rows', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        status: 'done',
        finished_at: NOW,
        context_window: {
          used_tokens: 15_000,
          limit_tokens: 200_000,
          percent: 7.5,
          suggest_handoff: false,
          cached_tokens: 9_000,
          uncached_tokens: 6_000,
          source: 'agy_session_db',
          categories: [
            { label: 'System Prompt', tokens: 3000 },
            { label: 'User Messages', tokens: 12_000 },
          ],
        },
      })
    );
    await flushMicrotasks();
    const pop = await openPopover(container, 'context');
    assert.ok(pop);
    assert.match(collectText(pop), /System Prompt/u);
    assert.match(collectText(pop), /User Messages/u);
    assert.match(collectText(pop), /3\.0k · 2%/u);
    assert.match(collectText(pop), /12\.0k · 6%/u);
    assert.match(collectText(pop), /剩余空间/u);
    assert.match(collectText(pop), /185\.0k · 93%/u);
    assert.doesNotMatch(
      collectText(pop),
      /缓存读取|未缓存输入/u,
      'categories replace the estimate'
    );
    assert.ok(pop.querySelector('.braid-metric-bar-cat-0'), 'category one keeps its own tone');
    assert.ok(pop.querySelector('.braid-metric-bar-cat-1'), 'category two keeps its own tone');
    assert.ok(pop.querySelector('.braid-metric-dot.is-cat-0'));
    assert.ok(pop.querySelector('.braid-metric-bar-free'), 'the free share stays a quiet slot');
    wb.destroy();
  });
});

// Codex `turn.completed` usage is cumulative across requests: the official window split must win,
// so a 728k cached total can never be presented as the current 34k cache read.
test('a Codex official context window keeps its exact cached and uncached split', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        target: 'codex',
        status: 'done',
        finished_at: NOW,
        usage: { input_tokens: 2_230_022, cached_input_tokens: 728_067, output_tokens: 24_133 },
        context_window: {
          used_tokens: 40_861,
          cached_tokens: 34_432,
          uncached_tokens: 6_429,
          limit_tokens: 570_000,
          percent: 7.2,
          suggest_handoff: false,
          source: 'codex_rollout',
        },
      })
    );
    await flushMicrotasks();
    const row = container.querySelector('[data-metrics-row="true"]');
    assert.match(collectText(row), /2\.3M · 33%/u, 'cumulative tokens are never double counted');
    const pop = await openPopover(container, 'context');
    assert.ok(pop);
    assert.match(collectText(pop), /34\.4k/u);
    assert.match(collectText(pop), /6\.4k/u);
    assert.match(collectText(pop), /529\.1k/u);
    assert.doesNotMatch(collectText(pop), /728\.1k/u, 'the cumulative cache read never leaks in');
    wb.destroy();
  });
});

// Wave 3 telemetry: a throughput curve with the cache-hit curve on top, the average as a dashed
// line, and the last step as a chip.
test('the stats popover renders a dual-curve throughput sparkline', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        status: 'done',
        finished_at: NOW,
        usage_stats: {
          input_tokens: 5000,
          cached_tokens: 4000,
          uncached_tokens: 1000,
          output_tokens: 900,
          total_tokens: 5900,
          cache_hit_pct: 80,
          input_includes_cache: true,
          cost_usd: 0.0042,
          cost_kind: 'estimated',
        },
        telemetry: {
          source: 'agy_session_db',
          step_metrics: [
            { step: 1, output_tokens: 100, cache_hit_pct: 70, tok_per_s: 50 },
            { step: 2, output_tokens: 200, cache_hit_pct: 80, tok_per_s: 40 },
            { step: 3, output_tokens: 300, cache_hit_pct: 90, tok_per_s: 26, ttft_ms: 5605 },
          ],
          speed: { avg_tps: 26, peak_tps: 50, latest_tps: 1.9 },
          timing_ms: { tool_ms: 4000, tool_samples: 3, model_ms: 10000, ttft_ms: 5605 },
        },
      })
    );
    await flushMicrotasks();
    const pill = container.querySelector('[data-metric-pill="stats"]');
    assert.match(collectText(pill), /5\.9k · 80%/u, 'a settled run reports tokens and cache hit');
    const stats = await openPopover(container, 'stats');
    assert.ok(stats);
    assert.match(collectText(stats), /≈\$0\.0042/u, 'an estimated cost is marked');
    assert.match(collectText(stats), /平均速度26 tok\/s/u);
    assert.match(collectText(stats), /峰值速度50 tok\/s/u);
    assert.match(collectText(stats), /最新速度1\.9 tok\/s/u);
    const card = stats.querySelector('[data-spark-mode="speed"]');
    assert.ok(card, 'two or more throughput points pick the speed curve');
    assert.equal(card.dataset.sparkCache, '3', 'every step reports a cache percentage');
    assert.match(collectText(card), /速度与缓存/u);
    assert.match(collectText(card), /3 步 · 均值 26 tok\/s/u);
    assert.match(collectText(card), /速度 \(tok\/s\)/u);
    assert.match(collectText(card), /缓存命中率 \(%\)/u);
    assert.match(collectText(card), /输出 Token 300/u, 'the last step keeps its detail chip');
    assert.match(collectText(card), /TTFT 5\.6s/u);
    assert.equal(card.querySelector('.braid-spark-plot').firstChild.tagName, 'svg');
    assert.match(collectText(stats), /模型用时10s/u);
    assert.match(collectText(stats), /首 Token 延迟5\.6s/u);
    wb.destroy();
  });
});

// Historical runs carry no timestamps, so they have no tok/s: the output tokens are the honest
// fallback curve and the cache hit still rides along.
test('a timestamp-less historical run falls back to the output-token curve', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        id: 'dsh-261211065743-4e31c8',
        status: 'done',
        finished_at: NOW,
        usage: { input_tokens: 1000, output_tokens: 180, cached_tokens: 900 },
        telemetry: {
          source: 'events_jsonl',
          step_metrics: [
            { step: 1, output_tokens: 120, cache_hit_pct: 90 },
            { step: 2, output_tokens: 60, cache_hit_pct: 95 },
          ],
          speed: null,
          timing_ms: null,
        },
      })
    );
    await flushMicrotasks();
    const pill = container.querySelector('[data-metric-pill="stats"]');
    assert.match(collectText(pill), /1\.2k · 90%/u);
    const stats = await openPopover(container, 'stats');
    assert.ok(stats);
    const card = stats.querySelector('[data-spark-mode="output"]');
    assert.ok(card, 'without tok/s the output tokens carry the curve');
    assert.equal(card.dataset.sparkPoints, '2');
    assert.equal(card.dataset.sparkCache, '2');
    assert.match(collectText(card), /2 步输出/u);
    assert.match(collectText(card), /输出 Token/u);
    assert.match(collectText(card), /缓存命中率 \(%\)/u);
    wb.destroy();
  });
});

test('a single step renders no sparkline at all', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        status: 'done',
        finished_at: NOW,
        usage_stats: {
          input_tokens: 120,
          cached_tokens: 0,
          uncached_tokens: 120,
          output_tokens: 40,
          total_tokens: 160,
          cache_hit_pct: 0,
          input_includes_cache: false,
          cost_usd: null,
          cost_kind: null,
        },
        telemetry: { step_metrics: [{ step: 1, output_tokens: 40, tok_per_s: 5 }], speed: null },
      })
    );
    await flushMicrotasks();
    const stats = await openPopover(container, 'stats');
    assert.ok(stats);
    assert.equal(stats.querySelector('[data-spark-mode]'), null, 'one point is not a curve');
    wb.destroy();
  });
});

test('the more-statistics fold reveals token detail and the multi-round roll-up', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const wb = mount(
      BraidBoard,
      container,
      boardJob({
        status: 'done',
        finished_at: NOW,
        usage: { input_tokens: 20_800, output_tokens: 360, cached_tokens: 19_400 },
      }),
      {
        thread_job_ids: ['job-1', 'job-0', 'job-2'],
        thread_usage: {
          turns: 3,
          input_tokens: 20_800,
          cached_tokens: 19_400,
          uncached_tokens: 1400,
          output_tokens: 360,
          total_tokens: 21_160,
          elapsed_ms: 84_000,
          cost_usd: 0.12,
        },
      }
    );
    await flushMicrotasks();
    const collapsed = await openPopover(container, 'stats');
    assert.ok(collapsed.querySelector('[data-action="toggle-metrics-more"]'));
    assert.match(collectText(collapsed), /更多统计/u);
    assert.doesNotMatch(collectText(collapsed), /多轮累计/u);

    collapsed.querySelector('[data-action="toggle-metrics-more"]').click();
    await flushMicrotasks();
    const open = container.querySelector('[data-metric-popover="stats"]');
    assert.ok(open);
    assert.match(collectText(open), /收起统计/u);
    assert.match(collectText(open), /输入 Token1\.4k/u);
    assert.match(collectText(open), /缓存读取19\.4k/u);
    assert.match(collectText(open), /输出 Token360/u);
    assert.match(collectText(open), /工具调用3/u);
    assert.match(collectText(open), /多轮累计3 轮 · 21\.2k tok · 1:24/u);
    wb.destroy();
  });
});

// A capsule that has nothing to report must never print the old "19 · —" stub.
test('a tokenless stats capsule never prints a dash separator', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const steps = mount(BraidBoard, container, boardJob({ id: 'steps-1', usage: null }));
    await flushMicrotasks();
    const withSteps = collectText(container.querySelector('[data-metric-pill="stats"]'));
    assert.equal(withSteps, '3 步', 'a tokenless run names its step count');
    assert.doesNotMatch(withSteps, /·/u);
    steps.destroy();

    const idle = mount(
      BraidBoard,
      container,
      boardJob({ id: 'idle-1', usage: null, elapsed_ms: 240_000 }),
      { timeline: { items: [], byte_offset: 0 } }
    );
    await flushMicrotasks();
    const pill = collectText(container.querySelector('[data-metric-pill="stats"]'));
    assert.equal(pill, '4:00', 'with nothing to report the capsule shows the duration');
    assert.doesNotMatch(pill, /·|—/u);
    idle.destroy();
  });
});

test('the sparkline markup stays token-driven and dual-curve', () => {
  // The fake DOM cannot parse SVG, so the pinned attributes are checked at the source that
  // produces them: no raw colours, both curves, the dashed average and the 220×56 frame.
  const src = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'ui', 'parts', 'inspector-metrics-chart.js'),
    'utf8'
  );
  assert.match(src, /viewBox="0 0 /u);
  assert.match(src, /class="braid-spark-svg"/u);
  assert.match(src, /stroke="var\(--braid-green\)"/u, 'the cache curve uses the green token');
  assert.match(src, /fill="var\(--braid-accent\)" fill-opacity="0\.14"/u, 'the area stays subtle');
  assert.match(src, /stroke="var\(--braid-muted\)" stroke-dasharray="3 3"/u);
  assert.doesNotMatch(src, /#[0-9a-f]{3,8}\b/iu, 'no raw hex colours in the chart part');
});

test('metric popovers stay inside their column and rise from the reply footer', () => {
  const css = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'ui', 'parts', 'workbench-panel.css'),
    'utf8'
  );
  const anchorBlock = /\.braid-metrics-anchor\s*\{([^}]*)\}/u.exec(css);
  assert.ok(anchorBlock, 'expected .braid-metrics-anchor rule');
  assert.doesNotMatch(
    anchorBlock[1],
    /\bposition\s*:\s*relative\b/u,
    'anchor must not trap popover positioning to a narrow pill'
  );
  assert.doesNotMatch(
    css,
    /\.braid-metric-popover\.is-stats\s*\{[^}]*\bright\s*:\s*0\b/u,
    'stats popover must not project 248px leftward from a mid-row pill'
  );
  const asidePop = /\.braid-ins-aside\s+\.braid-metric-popover\s*\{([^}]*)\}/u.exec(css);
  assert.ok(asidePop, 'expected .braid-ins-aside .braid-metric-popover containment rule');
  assert.match(asidePop[1], /\bright\s*:\s*0\b/u);
  assert.match(asidePop[1], /\bwidth\s*:\s*auto\b/u);
  assert.match(asidePop[1], /\bmax-width\s*:\s*100%/u);

  const footerPop = /\.braid-msg-foot\s+\.braid-metric-popover\s*\{([^}]*)\}/u.exec(css);
  assert.ok(footerPop, 'the reply footer needs its own upward popover anchor');
  assert.match(footerPop[1], /\btop\s*:\s*auto\b/u);
  assert.match(footerPop[1], /\bbottom\s*:\s*calc\(100%\s*\+\s*6px\)/u);
});
