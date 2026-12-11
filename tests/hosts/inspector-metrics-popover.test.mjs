// Slice 4A A3: dual metric capsules (context ring + efficiency rollup), one popover at a time.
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

function makeAdapter(job) {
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

function mount(BraidBoard, container, job) {
  return BraidBoard.mountWorkbench(container, makeAdapter(job));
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
    assert.match(collectText(row), /3 · 43%/u, 'the stats pill carries the step count');
    assert.equal(container.querySelector('[data-metric-popover]'), null);

    row.querySelector('[data-metric-pill="context"]').click();
    await flushMicrotasks();
    const context = container.querySelector('[data-metric-popover="context"]');
    assert.ok(context);
    assert.equal(container.querySelector('[data-metric-popover="stats"]'), null);
    assert.match(collectText(context), /缓存读取/u);
    assert.match(collectText(context), /未缓存输入/u);
    assert.match(collectText(context), /剩余空间/u);
    assert.match(collectText(context), /90\.0k/u);
    assert.match(collectText(context), /34\.0k/u);

    container.querySelector('[data-metric-pill="stats"]').click();
    await flushMicrotasks();
    const stats = container.querySelector('[data-metric-popover="stats"]');
    assert.ok(stats, 'the second capsule opens its rollup');
    assert.equal(
      container.querySelector('[data-metric-popover="context"]'),
      null,
      'only one is open'
    );
    assert.match(collectText(stats), /工具调用/u);
    assert.match(collectText(stats), /缓存读取/u);
    assert.match(collectText(stats), /工具耗时4s/u);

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
    row.querySelector('[data-metric-pill="context"]').click();
    await flushMicrotasks();
    const pop = container.querySelector('[data-metric-popover="context"]');
    assert.ok(pop);
    const handoff = pop.querySelector('[data-action="context-handoff"]');
    assert.ok(handoff, 'a high watermark offers the one-click handoff');
    handoff.click();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-handoff-agent="codex"]'));
    wb.destroy();
  });
});

test('aside metrics popover stays within the row width without left clipping', () => {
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
});
