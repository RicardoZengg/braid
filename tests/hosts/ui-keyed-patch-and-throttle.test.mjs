import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  collectText,
  createFakeNode,
  flushMicrotasks,
  withFakeBoardEnv,
} from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const PARTS_DIR = path.join(ROOT_DIR, 'src', 'ui', 'parts');
const CLIENT_PATH = path.join(ROOT_DIR, 'dsh', 'client.js');

// The patcher and the slimers are plain scripts inside the generated bundle; load them in a bare
// context so their behaviour can be asserted directly.
function loadScript(fileName, exportName) {
  const code = fs.readFileSync(path.join(PARTS_DIR, fileName), 'utf8');
  const context = vm.createContext({ console });
  vm.runInContext(`${code}\n;globalThis.__export = ${exportName};`, context);
  return context.__export;
}

function makeWorkbenchAdapter(jobs, options = {}) {
  const state = { boardCalls: 0, detailCalls: [], diffCalls: 0, status: null, emit: null };
  const detailBase = options.detail || {};
  const adapter = {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: '/repo/braid', sessionId: 'sess-a' }),
    fetchBoard: async () => {
      state.boardCalls += 1;
      return { workspace: '/repo/braid', caller_session_id: 'sess-a', jobs };
    },
    fetchDetail: async (id, opts) => {
      state.detailCalls.push({ id, opts: opts || {} });
      if (typeof options.fetchDetail === 'function') return options.fetchDetail(id, opts, state);
      return { ok: true, job_id: id, ...detailBase };
    },
    fetchDiff: async () => {
      state.diffCalls += 1;
      return { ok: true, is_git: true, files: [], diff: '' };
    },
    subscribeEvents: (onChange, onStatus) => {
      state.emit = onChange;
      state.status = onStatus;
      return () => {};
    },
  };
  return { adapter, state };
}

function runningJob(id = 'live-1') {
  return {
    id,
    target: 'agy',
    status: 'running',
    model: 'gemini-4-neon',
    effort: 'low',
    caller_host: 'agy',
    caller_session_id: 'sess-a',
    caller_session_title: 'Parent session',
    prompt_preview: 'Stream a long task',
    started_at: '2026-12-06T01:00:00Z',
  };
}

function timelineDetail(items, byteOffset, job) {
  return {
    ok: true,
    job_id: job.id,
    job,
    prompt: 'Stream a long task',
    result_text: '',
    timeline: { items, byte_offset: byteOffset },
    progress: { activities: [], touched_files: [] },
  };
}

test('patchKeyedChildren reuses node identity, reorders minimally, inserts and drops keys', () => {
  const patchKeyedChildren = loadScript('dom-patch.js', 'patchKeyedChildren');
  const host = createFakeNode('div');
  const created = [];
  const updated = [];
  const options = {
    getKey: (item) => item.id,
    create: (item) => {
      created.push(item.id);
      const node = createFakeNode('div');
      node.className = `row-${item.id}`;
      node.appendChild(createFakeNode('span'));
      return node;
    },
    update: (node, item) => {
      updated.push(`${item.id}:${item.label}`);
      node.dataset.label = item.label;
    },
  };

  patchKeyedChildren(
    host,
    [
      { id: 'a', label: 'a1' },
      { id: 'b', label: 'b1' },
      { id: 'c', label: 'c1' },
    ],
    options
  );
  assert.deepEqual(created, ['a', 'b', 'c']);
  assert.equal(host.children.length, 3);
  const [nodeA, nodeB, nodeC] = host.children.slice();

  // No change in keys: every node is reused and nothing is detached or re-created.
  created.length = 0;
  updated.length = 0;
  patchKeyedChildren(
    host,
    [
      { id: 'a', label: 'a2' },
      { id: 'b', label: 'b2' },
      { id: 'c', label: 'c2' },
    ],
    options
  );
  assert.deepEqual(created, [], 'unchanged keys must never re-create nodes');
  assert.deepEqual(updated, ['a:a2', 'b:b2', 'c:c2'], 'each reused node is patched in place');
  assert.equal(host.children[0], nodeA);
  assert.equal(host.children[1], nodeB);
  assert.equal(host.children[2], nodeC);

  // Reorder: only the moved node is re-inserted, the others keep their identity.
  patchKeyedChildren(
    host,
    [
      { id: 'a', label: 'a2' },
      { id: 'c', label: 'c2' },
      { id: 'b', label: 'b2' },
    ],
    options
  );
  assert.deepEqual(created, []);
  assert.equal(host.children[0], nodeA);
  assert.equal(host.children[1], nodeC);
  assert.equal(host.children[2], nodeB);

  // Insert a new key in the middle, then drop a stale one.
  patchKeyedChildren(
    host,
    [
      { id: 'a', label: 'a2' },
      { id: 'x', label: 'x1' },
      { id: 'c', label: 'c2' },
    ],
    options
  );
  assert.deepEqual(created, ['x'], 'only the unseen key is created');
  assert.equal(host.children.length, 3);
  assert.equal(host.children[0], nodeA);
  assert.equal(host.children[1].className, 'row-x');
  assert.equal(host.children[2], nodeC);
  assert.equal(nodeB.parentNode, null, 'stale key must be detached');

  // Empty list clears without touching the container node itself.
  patchKeyedChildren(host, [], options);
  assert.equal(host.children.length, 0);
});

test('patchKeyedChildren leaves a scrolled container at rest on a no-op refresh', () => {
  const patchKeyedChildren = loadScript('dom-patch.js', 'patchKeyedChildren');
  const host = createFakeNode('div');
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const options = { getKey: (item) => item.id, create: () => createFakeNode('div') };
  patchKeyedChildren(host, items, options);
  host.scrollTop = 240;
  const [nodeA] = host.children.slice();

  // A refresh that changes nothing but the item payload must not move a single node.
  patchKeyedChildren(host, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], options);
  assert.equal(host.scrollTop, 240);
  assert.equal(host.children[0], nodeA, 'row identity survives a no-op refresh');
});

test('minify-lite keeps regex, string and template literals while dropping comments', async () => {
  const mod = await import(new URL('../../src/ui/sync-dsh-client.mjs', import.meta.url).href);
  const js = [
    'const HDR = /^diff --git a\\/(.+?) b\\/(.+)$/u;',
    "const url = 'https://example.com/a//b';",
    '// a line comment that must disappear',
    '/* a block comment */',
    'const tpl = `keep   spacing ${url} and // slashes`;',
    'const ratio = total / count;',
  ].join('\n');
  const slim = mod.minifyJs(js);
  assert.ok(slim.includes('/^diff --git a\\/(.+?) b\\/(.+)$/u'), 'regex literals stay verbatim');
  assert.ok(slim.includes("'https://example.com/a//b'"), 'string literals stay verbatim');
  assert.ok(slim.includes('keep   spacing'), 'template literal spacing stays verbatim');
  assert.ok(!slim.includes('a line comment'), 'line comments are stripped');
  assert.ok(!slim.includes('a block comment'), 'block comments are stripped');
  assert.ok(slim.includes('total/count'), 'division is not mistaken for a regex');
  const incr = mod.minifyJs('for (let i = 0; i < n; i++) { x(i); } const y = a + +b;');
  assert.ok(incr.includes('i++'), 'postfix increment stays one token');
  assert.ok(incr.includes('a+ +b'), 'unary plus keeps its separating space');
  assert.doesNotThrow(() => new Function(incr));
  assert.doesNotThrow(() => new Function(slim));
  const asi = 'let a = 2, b = 3\na++\nb--\nconst re = /ab/\nreturn [a, b, re.test("ab")]';
  assert.deepEqual(new Function(mod.minifyJs(asi))(), [3, 2, true]);

  const css = [
    '/* dropped */',
    '.braid-mini-btn { color: var(--braid-ink); }',
    '@media (max-width: 720px) { .a .b { margin: 0 auto; } }',
    '.x::after { content: "a  b"; background: url("a b.png"); }',
    '.fade { transition: opacity 0.14s ease; }',
    '.keep { content: "0.5"; }',
  ].join('\n');
  const slimCss = mod.minifyCss(css);
  assert.ok(!slimCss.includes('dropped'));
  assert.ok(slimCss.includes('.braid-mini-btn{color:var(--braid-ink)}'));
  assert.ok(slimCss.includes('@media (max-width:720px)'), 'media prelude keeps its spacing');
  assert.ok(slimCss.includes('.a .b'), 'descendant combinators keep their space');
  assert.ok(slimCss.includes('content:"a  b"'), 'css strings stay verbatim');
  assert.ok(slimCss.includes('opacity .14s'), 'leading zeros in numbers are dropped');
  assert.ok(slimCss.includes('content:"0.5"'), 'quoted text is never rewritten');
  assert.ok(slimCss.includes('url("a b.png")'), 'url() stays verbatim');
});

test('live SSE refresh patches the stage in place and asks for sinceOffset deltas', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts }) => {
    const job = runningJob();
    const items = [
      { kind: 'tool', id: 'tool-1', tool: 'read_file', status: 'done', input_preview: 'a.mjs' },
      { kind: 'text', text: 'streaming one' },
    ];
    let byteOffset = 120;
    const { adapter, state } = makeWorkbenchAdapter([job], {
      fetchDetail: async (id, opts) => {
        if (!opts || (!opts.timelineOnly && !opts.sinceOffset)) {
          return timelineDetail(items, byteOffset, job);
        }
        byteOffset += 60;
        return {
          ok: true,
          job_id: id,
          incremental: true,
          job,
          timeline: {
            items: [{ kind: 'tool', id: `tool-${byteOffset}`, tool: 'edit_file', status: 'done' }],
            byte_offset: byteOffset,
          },
        };
      },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    state.status(true);
    const root = container.querySelector('.braid-ins');
    const card = container.querySelector('.braid-wb-card');
    const main = container.querySelector('.braid-ins-main');
    const promptNode = container.querySelector('.braid-msg-user-wrap');
    assert.ok(root && card && main && promptNode);
    main.scrollTop = 240;
    // Stand-in for a live text selection: focus a node inside the conversation column.
    doc.activeElement = promptNode;
    const firstDetail = state.detailCalls.length;
    assert.equal(firstDetail, 1, 'mount issues exactly one full detail fetch');
    assert.equal(state.detailCalls[0].opts.timelineOnly, undefined);

    const fired = new Set();
    for (let i = 0; i < 5; i += 1) {
      const before = state.detailCalls.length;
      state.emit({ type: 'board_changed', jobId: job.id });
      const timers = [...timeouts.entries()].filter(
        ([id, entry]) => entry.ms <= 400 && !fired.has(id)
      );
      assert.ok(timers.length >= 1, 'a burst arms one throttled SSE detail refresh');
      for (const [id, entry] of timers) {
        fired.add(id);
        entry.cb();
      }
      await flushMicrotasks();
      assert.equal(state.detailCalls.length, before + 1, 'one delta fetch per SSE burst');
    }

    const liveCalls = state.detailCalls.slice(1);
    assert.equal(liveCalls.length, 5);
    for (const call of liveCalls) {
      assert.equal(call.opts.timelineOnly, true, 'live refresh asks for the timeline delta only');
      assert.ok(call.opts.sinceOffset > 0, 'live refresh forwards the byte offset');
      assert.equal(call.opts.full, false);
    }
    assert.equal(
      container.querySelector('.braid-ins'),
      root,
      'the stage root node is never replaced'
    );
    assert.equal(
      container.querySelector('.braid-wb-card'),
      card,
      'the sidebar card is never replaced'
    );
    assert.equal(container.querySelector('.braid-ins-main'), main);
    assert.equal(main.scrollTop, 240, 'scrollTop survives rapid live updates');
    assert.equal(doc.activeElement, promptNode, 'focus/selection survives rapid live updates');
    assert.equal(container.querySelector('.braid-msg-user-wrap'), promptNode);
    const rows = container.querySelectorAll('.braid-live-tool').length;
    assert.equal(rows, 6, 'delta rows accumulate in the mounted live list');

    wb.destroy();
  });
});

test('timeline-only SSE avoids board scans and a reconnect reconciles once', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    const job = runningJob();
    const { adapter, state } = makeWorkbenchAdapter([job], {
      detail: timelineDetail([], 100, job),
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    state.status(true);
    const emit = async (payload) => {
      state.emit(payload);
      for (const [id, entry] of [...timeouts]) {
        if (entry.ms > 400) continue;
        timeouts.delete(id);
        entry.cb();
      }
      await flushMicrotasks();
    };
    await emit({ jobIds: [job.id], timelineOnly: true });
    assert.equal(state.detailCalls.at(-1).opts.timelineOnly, true);
    assert.equal(state.boardCalls, 1);
    await emit({ jobIds: ['new-job'], timelineOnly: true });
    assert.equal(state.boardCalls, 2, 'unrecognized jobs need a full reconciliation');
    await emit({ jobId: job.id, file: job.id + '.events.jsonl' });
    assert.equal(state.boardCalls, 3, 'mixed changes can end with a timeline append');
    const before = state.detailCalls.length;
    state.status(false);
    state.status(true);
    state.status(true);
    await flushMicrotasks();
    assert.equal(state.boardCalls, 4);
    assert.equal(state.detailCalls.length, before + 1, 'catch up missed timeline-only appends');
    assert.equal(state.detailCalls.at(-1).opts.sinceOffset, 100);
    wb.destroy();
  });
});

test('a delta asking for full_refresh_required triggers one full detail fetch', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    const job = runningJob('flip-1');
    let mode = 'full';
    const calls = [];
    const { adapter, state } = makeWorkbenchAdapter([job]);
    adapter.fetchDetail = async (id, opts) => {
      calls.push(opts || {});
      if (mode === 'full') {
        mode = 'delta';
        return timelineDetail(
          [{ kind: 'tool', id: 't1', tool: 'read_file', status: 'done' }],
          90,
          job
        );
      }
      if (mode === 'delta') {
        mode = 'settled';
        return {
          ok: true,
          incremental: true,
          full_refresh_required: true,
          job: { ...job, status: 'done' },
          timeline: { items: [], byte_offset: 130 },
        };
      }
      return {
        ok: true,
        job_id: id,
        job: { ...job, status: 'done' },
        result_text: 'finished reply',
        timeline: { items: [], byte_offset: 140 },
      };
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    state.status(true);
    state.emit({ type: 'board_changed', jobId: job.id });
    const timer = [...timeouts.values()].find((entry) => entry.ms === 0 || entry.ms === 350);
    assert.ok(timer, 'SSE refresh is throttled, not dropped');
    timer.cb();
    await flushMicrotasks();

    assert.equal(calls.length, 3, 'one delta followed by one authoritative full snapshot');
    assert.equal(calls[1].timelineOnly, true);
    assert.equal(calls[2].full, true, 'the follow-up is a full detail fetch');
    assert.match(
      collectText(container.querySelector('.braid-ins-stream')),
      /finished reply/u,
      'the full snapshot replaces the cached detail'
    );
    wb.destroy();
  });
});

test('healthy SSE suppresses the fallback live poll and a drop restores it', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    const job = runningJob('sse-1');
    const { adapter, state } = makeWorkbenchAdapter([job], {
      detail: { prompt: 'Task', result_text: '', timeline: { items: [], byte_offset: 10 } },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const fallback = () => [...timeouts.values()].filter((entry) => entry.ms === LIVE_POLL_MS);
    assert.equal(fallback().length, 1, 'no SSE yet: the 1.5s fallback poll is armed');

    state.status(true);
    assert.equal(fallback().length, 0, 'healthy SSE replaces the fallback detail poll');

    state.status(false);
    assert.equal(fallback().length, 1, 'a dropped SSE stream restores the fallback poll');

    const before = state.detailCalls.length;
    fallback()[0].cb();
    await flushMicrotasks();
    assert.equal(state.detailCalls.length, before + 1, 'the fallback poll really refetches');
    wb.destroy();
  });
});

const LIVE_POLL_MS = 1500;

test('M06: visible workbench rechecks silent jobs even with connected SSE', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, timeouts }) => {
    const jobs = [{ ...runningJob('quiet'), execution_seq: 1, live_state: 'initializing' }];
    const { adapter, state } = makeWorkbenchAdapter(jobs, {
      fetchDetail: () => ({ ok: true, job: jobs[0], timeline: { items: [] }, result_text: '' }),
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    state.status(true);
    const fallback = [...timeouts.values()].find((e) => e.ms === 10000);
    assert.ok(fallback);
    const before = state.boardCalls;
    jobs[0] = {
      ...jobs[0],
      status: 'crashed',
      live_state: 'error',
      worker_check: { state: 'reused' },
    };
    fallback.cb();
    await flushMicrotasks();
    assert.equal(state.boardCalls, before + 1);
    assert.equal(
      [...timeouts.values()].some((e) => e.ms === 25000),
      true
    );
    wb.destroy();
  });
});

test('hiding the document clears every polling timer and the reveal catches up once', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, doc, container, timeouts }) => {
    const job = runningJob('hide-1');
    const { adapter, state } = makeWorkbenchAdapter([job], {
      detail: { prompt: 'Task', result_text: '', timeline: { items: [], byte_offset: 10 } },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    state.status(true);
    assert.ok(timeouts.size > 0, 'a running task keeps timers armed while visible');

    doc.hidden = true;
    doc.emit('visibilitychange');
    state.status(false);
    // Only the one-shot SSE release timer may survive: no polling wake-ups in the background.
    const polling = [...timeouts.values()].filter((entry) => entry.ms !== 2000);
    assert.deepEqual(
      polling.map((entry) => entry.ms),
      [],
      'hiding must leave zero polling timers behind'
    );
    const boardCallsHidden = state.boardCalls;
    for (const entry of [...timeouts.values()]) entry.cb();
    await flushMicrotasks();
    assert.equal(state.boardCalls, boardCallsHidden, 'no background refresh runs while hidden');

    const detailCallsHidden = state.detailCalls.length;
    doc.hidden = false;
    doc.emit('visibilitychange');
    await flushMicrotasks();
    state.status(true);
    await flushMicrotasks();
    assert.equal(state.detailCalls.length, detailCallsHidden + 1);
    assert.equal(
      state.boardCalls,
      boardCallsHidden + 1,
      'revealing triggers exactly one immediate catch-up refresh'
    );
    assert.ok(
      [...timeouts.values()].some((entry) => entry.ms > 1000),
      'the poll chain restarts after the catch-up'
    );
    wb.destroy();
  });
});

test('generated dsh/client.js bundle stays drift-free and mounts cleanly', async () => {
  const clientCode = fs.readFileSync(CLIENT_PATH, 'utf8');
  const size = Buffer.byteLength(clientCode, 'utf8');
  assert.doesNotMatch(clientCode, /globalThis\.BraidBoard\s*=/);
  assert.match(clientCode, /\bconst BRAID_BOARD_CSS\b/);

  const mod = await import(new URL('../../src/ui/sync-dsh-client.mjs', import.meta.url).href);
  assert.equal(
    mod.syncDshClient({ write: false }).changed,
    false,
    'generated bundle has zero drift'
  );
  assert.equal(size, Buffer.byteLength(mod.buildDshClientBundle(), 'utf8'));

  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const inst = BraidBoard.mount(container, {
      host: 'agy',
      fetchBoard: async () => ({ workspace: '/repo', jobs: [] }),
    });
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-board'), 'BraidBoard mounts from the slimmed bundle');
    inst.destroy();

    const wb = BraidBoard.mountWorkbench(container, makeWorkbenchAdapter([runningJob()]).adapter);
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-wb'), 'workbench mounts from the slimmed bundle');
    wb.destroy();
  });
});
