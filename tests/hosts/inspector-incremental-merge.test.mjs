// Slice 3A: an incremental (`sinceOffset`) detail block must merge into the timeline already on
// screen instead of concatenating a second bare `✓ tool` row and resetting the tool counter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT_DIR } from '../helpers/paths.mjs';

function loadMerge() {
  const code = fs
    .readFileSync(path.join(ROOT_DIR, 'src', 'ui', 'parts', 'inspector-shared.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  const context = vm.createContext({});
  vm.runInContext(`${code}\n;globalThis.__merge = mergeIncrementalTimeline;`, context);
  return context.__merge;
}

const merge = loadMerge();

function toolRow(id, extra = {}) {
  return {
    kind: 'tool',
    id,
    tool: 'read_file',
    status: 'running',
    input_preview: 'src/a.mjs',
    output_preview: '',
    ts: 1,
    ...extra,
  };
}

test('incremental merge folds a cross-chunk tool_result into its existing row', () => {
  const base = {
    items: [toolRow('c1'), { kind: 'thinking', text: 'plan' }],
    total_tool_calls: 90,
    total_thinking: 4,
    byte_offset: 100,
    live_state: 'tool',
    active_tool: 'read_file',
    last_event_ts: 't-100',
    streaming_text: 'partial',
  };
  // The delta only carries the result: its tool_use lives in an earlier chunk, so a naive concat
  // renders a second generic `✓ tool` line next to the real row.
  const delta = {
    items: [
      {
        kind: 'tool',
        id: 'c1',
        tool: 'tool',
        status: 'done',
        input_preview: '',
        output_preview: 'ok',
        ts: 2,
      },
      { kind: 'tool', id: 'c2', tool: 'write_file', status: 'running', input_preview: 'src/b.mjs' },
    ],
    total_tool_calls: 2,
    total_thinking: 0,
    byte_offset: 260,
    live_state: 'tool',
    active_tool: 'write_file',
    last_event_ts: 't-260',
    streaming_text: 'partial more',
  };
  const merged = merge(base, delta, 400);

  assert.equal(merged.items.length, 3, 'the result row merges in place, only the new tool appends');
  const c1 = merged.items.find((row) => row.id === 'c1');
  assert.equal(c1.tool, 'read_file', 'the specific tool name survives the merge');
  assert.equal(c1.input_preview, 'src/a.mjs', 'the earlier input preview survives the merge');
  assert.equal(c1.status, 'done');
  assert.equal(c1.output_preview, 'ok');
  assert.equal(c1.ts, 2);
  assert.equal(
    merged.items.filter((row) => row.kind === 'tool' && row.id === 'c1').length,
    1,
    'a tool id never renders twice'
  );
  assert.equal(
    merged.items.filter((row) => row.kind === 'tool' && row.tool === 'tool').length,
    0,
    'no bare `✓ tool` row leaks into the stream'
  );
  // 90 accumulated + the one genuinely new tool; the block-local count of 2 never wins.
  assert.equal(merged.total_tool_calls, 91);
  assert.equal(merged.total_thinking, 4);
  assert.equal(merged.byte_offset, 260);
  assert.equal(merged.streaming_text, 'partial more');
});

test('incremental merge never lets a block-local count reset the accumulated one', () => {
  const base = { items: [], total_tool_calls: 90, total_thinking: 12, byte_offset: 10 };
  const delta = {
    items: [{ kind: 'thinking', text: 'next' }],
    total_tool_calls: 1,
    total_thinking: 1,
    byte_offset: 40,
  };
  const merged = merge(base, delta, 400);
  assert.equal(merged.total_tool_calls, 90);
  assert.equal(merged.total_thinking, 13, 'a new thought still adds to the accumulated count');
});

test('incremental merge keeps the live fields when a block carries no events', () => {
  const base = {
    items: [toolRow('c1')],
    total_tool_calls: 1,
    total_thinking: 0,
    byte_offset: 10,
    live_state: 'thinking',
    active_tool: 'read_file',
    last_event_ts: 't-1',
    streaming_text: 'still typing',
  };
  const delta = {
    items: [],
    total_tool_calls: 0,
    total_thinking: 0,
    byte_offset: 10,
    live_state: null,
    active_tool: null,
    last_event_ts: null,
    streaming_text: '',
  };
  const merged = merge(base, delta, 400);
  assert.equal(merged.live_state, 'thinking');
  assert.equal(merged.active_tool, 'read_file');
  assert.equal(merged.last_event_ts, 't-1');
  assert.equal(merged.streaming_text, 'still typing');
  assert.equal(merged.items.length, 1);
  assert.equal(merged.total_tool_calls, 1);
});

test('incremental merge never mutates the base timeline row objects', () => {
  const baseRow = toolRow('c1');
  const base = { items: [baseRow], total_tool_calls: 1 };
  const merged = merge(
    base,
    { items: [{ kind: 'tool', id: 'c1', status: 'done', output_preview: 'ok', ts: 2 }] },
    400
  );
  assert.equal(baseRow.status, 'running', 'the caller keeps its own snapshot untouched');
  assert.equal(baseRow.output_preview, '');
  assert.notEqual(merged.items[0], baseRow, 'the merged row is a fresh object');
  assert.equal(merged.items[0].status, 'done');
});

test('incremental merge bounds the live list but keeps the newest rows', () => {
  const base = {
    items: [
      { kind: 'text', text: 'a' },
      { kind: 'text', text: 'b' },
    ],
  };
  const delta = { items: [{ kind: 'text', text: 'c' }] };
  const merged = merge(base, delta, 2);
  assert.deepEqual(
    merged.items.map((row) => row.text),
    ['b', 'c']
  );
});
