// Part 1: readJobEventTimeline unit tests. UI rendering tests are appended below by the UI work.
// Codex command exit-code coverage lives in tests/hosts/codex-exit-code.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatchEvent, readJobEventTimeline } from '../../src/job-events-stream.mjs';
import { emptyEventTelemetry } from '../../src/context-window.mjs';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-events-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeLines(file, events) {
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

function buildDshEvents() {
  const events = [
    { type: 'session', sessionId: 's-1', cwd: '/repo' },
    { type: 'status', phase: 'turn_start', turn: 1 },
    { type: 'thinking', text: 'Plan: read the repo first.' },
    { type: 'text', text: 'Exploring the repository.' },
  ];
  for (let i = 0; i < 7; i += 1) {
    events.push({ type: 'tool_call', callId: `call-${i}`, tool: 'read', input: { path: `f${i}` } });
    events.push({
      type: 'tool_result',
      callId: `call-${i}`,
      result: `ok ${i}`,
      ...(i === 3 ? { isError: true } : {}),
    });
  }
  events.push({ type: 'thinking', text: 'Second thought.' });
  events.push({ type: 'thinking', text: 'Third thought.' });
  events.push({ type: 'text', text: 'Done exploring.' });
  events.push({ type: 'status', phase: 'turn_end' });
  events.push({ type: 'final', text: '## Final answer' });
  return events;
}

test('dsh events normalize thinking, text, tool merges and exact counts', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'job.events.jsonl'), buildDshEvents());
    const res = readJobEventTimeline(file);

    assert.equal(res.total_thinking, 3);
    assert.equal(res.total_tool_calls, 7);
    assert.equal(res.truncated, false);
    assert.equal(res.byte_offset, fs.statSync(file).size);

    const tools = res.items.filter((i) => i.kind === 'tool');
    assert.equal(tools.length, 7);
    assert.equal(tools.filter((t) => t.status === 'done').length, 6);
    assert.equal(tools.filter((t) => t.status === 'error').length, 1);
    assert.equal(tools[3].id, 'call-3');
    assert.equal(tools[3].tool, 'read');
    assert.equal(tools[3].output_preview, 'ok 3');

    assert.deepEqual(
      res.items.filter((i) => i.kind === 'thinking').map((i) => i.text),
      ['Plan: read the repo first.', 'Second thought.', 'Third thought.']
    );
    assert.deepEqual(
      res.items.filter((i) => i.kind === 'text').map((i) => i.text),
      ['Exploring the repository.', 'Done exploring.']
    );
    // `final` records streaming text without pushing an item.
    assert.equal(res.streaming_text, '## Final answer');
    assert.equal(res.items.filter((i) => i.kind === 'error').length, 0);
  });
});

test('maxItems caps to the latest items while counts stay exact', () => {
  withTempDir((tmp) => {
    const events = Array.from({ length: 40 }, (_, i) => ({ type: 'text', text: `chunk ${i}` }));
    const file = writeLines(path.join(tmp, 'cap.events.jsonl'), events);
    const res = readJobEventTimeline(file, { maxItems: 5 });

    assert.equal(res.items.length, 5);
    assert.equal(res.truncated, true);
    assert.equal(res.items.at(-1).text, 'chunk 39');
    assert.equal(res.items[0].text, 'chunk 35');
    assert.equal(res.byte_offset, fs.statSync(file).size);
  });
});

test('codex item events merge tool state and count once per item id', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'codex.events.jsonl'), [
      { type: 'thread.started', thread_id: 'th-1' },
      {
        type: 'item.started',
        item: { id: 'r-1', type: 'reasoning', text: 'Reasoning about it.' },
      },
      {
        type: 'item.completed',
        item: { id: 'r-1', type: 'reasoning', text: 'Reasoning about it.' },
      },
      { type: 'item.started', item: { id: 'm-1', type: 'agent_message', text: 'Hello.' } },
      {
        type: 'item.started',
        item: { id: 'c-1', type: 'command_execution', command: 'npm test' },
      },
      {
        type: 'item.completed',
        item: {
          id: 'c-1',
          type: 'command_execution',
          command: 'npm test',
          exit_code: 0,
          aggregated_output: 'all green',
        },
      },
      { type: 'turn.completed', usage: { input_tokens: 10 } },
    ]);
    const res = readJobEventTimeline(file);

    assert.equal(res.total_thinking, 1);
    assert.equal(res.total_tool_calls, 1);
    const tools = res.items.filter((i) => i.kind === 'tool');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].status, 'done');
    assert.equal(tools[0].tool, 'command_execution');
    assert.equal(tools[0].input_preview, 'npm test');
    assert.equal(tools[0].output_preview, 'all green');
    assert.equal(res.items.filter((i) => i.kind === 'thinking').length, 1);
    assert.equal(res.streaming_text, 'Hello.');
  });
});

test('claude assistant/user blocks merge tool_use with tool_result', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'claude.events.jsonl'), [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Let me read the file.' },
            { type: 'text', text: 'Reading now.' },
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/a.mjs' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'file body' }],
        },
      },
    ]);
    const res = readJobEventTimeline(file);

    assert.equal(res.total_thinking, 1);
    assert.equal(res.total_tool_calls, 1);
    const tools = res.items.filter((i) => i.kind === 'tool');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].id, 'tu-1');
    assert.equal(tools[0].tool, 'Read');
    assert.equal(tools[0].status, 'done');
    assert.equal(tools[0].output_preview, 'file body');
    assert.equal(res.streaming_text, 'Reading now.');
  });
});

test('incremental byteOffset reads only newly appended events', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'inc.events.jsonl');
    writeLines(file, [
      { type: 'thinking', text: 'first thought' },
      { type: 'text', text: 'first text' },
    ]);
    const first = readJobEventTimeline(file);
    assert.equal(first.items.length, 2);
    assert.equal(first.total_thinking, 1);

    fs.appendFileSync(
      file,
      JSON.stringify({ type: 'thinking', text: 'second thought' }) +
        '\n' +
        JSON.stringify({ type: 'text', text: 'second text' }) +
        '\n'
    );
    const second = readJobEventTimeline(file, { byteOffset: first.byte_offset });

    assert.deepEqual(
      second.items.map((i) => i.text),
      ['second thought', 'second text']
    );
    assert.equal(second.total_thinking, 1);
    assert.equal(second.byte_offset, fs.statSync(file).size);
  });
});

test('BUG-11 cached timeline merges an appended tool_result without double counting', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'cache.events.jsonl');
    writeLines(file, [{ type: 'tool_call', callId: 'c1', tool: 'read', input: { path: 'a.mjs' } }]);
    const first = readJobEventTimeline(file);
    assert.equal(first.total_tool_calls, 1);

    const appended = { type: 'tool_result', callId: 'c1', result: 'ok' };
    fs.appendFileSync(file, `${JSON.stringify(appended)}\n`);
    // The sidebar refreshes with no offset; the cache must merge instead of rescanning.
    const refreshed = readJobEventTimeline(file);
    const tools = refreshed.items.filter((i) => i.kind === 'tool');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].tool, 'read');
    assert.equal(tools[0].status, 'done');
    assert.equal(refreshed.total_tool_calls, 1, 'cached tool state must keep counting once');

    // An explicit offset still returns only the newly parsed delta.
    const delta = readJobEventTimeline(file, { byteOffset: first.byte_offset });
    assert.equal(delta.total_tool_calls, 1);
    assert.equal(delta.items.filter((i) => i.kind === 'tool').length, 1);
  });
});

test('partial trailing line is not consumed and resumes cleanly', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'partial.events.jsonl');
    const firstLine = '{"type":"text","text":"a"}\n';
    fs.writeFileSync(file, `${firstLine}{"type":"text","te`);

    const first = readJobEventTimeline(file);
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].text, 'a');
    assert.equal(first.byte_offset, Buffer.byteLength(firstLine, 'utf8'));
    assert.ok(first.byte_offset < fs.statSync(file).size);

    fs.writeFileSync(file, `${firstLine}{"type":"text","text":"b"}\n`);
    const second = readJobEventTimeline(file, { byteOffset: first.byte_offset });
    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].text, 'b');
    assert.equal(second.byte_offset, fs.statSync(file).size);
  });
});

test('missing, empty and undefined event files return the empty shape', () => {
  withTempDir((tmp) => {
    const emptyShape = {
      items: [],
      total_tool_calls: 0,
      total_thinking: 0,
      streaming_text: '',
      byte_offset: 0,
      truncated: false,
      live_state: 'initializing',
      active_tool: null,
      reconnect_attempt: 0,
      last_event_ts: null,
      timing_ms: { tool_ms: 0, tool_samples: 0 },
      telemetry: emptyEventTelemetry(),
    };
    assert.deepEqual(readJobEventTimeline(undefined), emptyShape);
    assert.deepEqual(readJobEventTimeline(path.join(tmp, 'nope.events.jsonl')), emptyShape);

    const emptyFile = path.join(tmp, 'empty.events.jsonl');
    fs.writeFileSync(emptyFile, '');
    assert.deepEqual(readJobEventTimeline(emptyFile), emptyShape);
  });
});

test('malformed JSON lines are skipped without breaking byte_offset', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'bad.events.jsonl');
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: 'text', text: 'before' }),
        '{not json at all',
        JSON.stringify({ type: 'text', text: 'after' }),
      ].join('\n') + '\n'
    );
    const res = readJobEventTimeline(file);
    assert.deepEqual(
      res.items.map((i) => i.text),
      ['before', 'after']
    );
    assert.equal(res.byte_offset, fs.statSync(file).size);
  });
});

test('oversized thinking text is bounded to 1200 chars with an ellipsis', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'big.events.jsonl'), [
      { type: 'thinking', text: 'x'.repeat(5000) },
    ]);
    const res = readJobEventTimeline(file);
    const thinking = res.items[0];
    assert.equal(thinking.kind, 'thinking');
    assert.equal(thinking.text.length, 1200);
    assert.ok(thinking.text.endsWith('…'));
  });
});

test('B7 AGY step_update tracks ACTIVE→DONE, coalesces text deltas and reports errors', () => {
  withTempDir((tmp) => {
    const step = (step_update) => ({ event: 'step_update', step_update });
    const file = writeLines(path.join(tmp, 'agy.events.jsonl'), [
      step({
        step_type: 'tool',
        step_index: 0,
        tool_name: 'read_file',
        state: 'ACTIVE',
        tool_info: { parameters: { path: 'a.mjs' } },
      }),
      step({ step_type: 'agent_response', text_delta: 'Hello ' }),
      step({ step_type: 'agent_response', text_delta: 'world' }),
      step({ step_type: 'tool', step_index: 0, state: 'DONE', tool_info: { output: 'file body' } }),
      step({
        step_type: 'tool',
        step_index: 1,
        state: 'ACTIVE',
        tool_info: { name: 'grep_search' },
      }),
      step({
        step_type: 'tool',
        step_index: 2,
        tool_name: 'run_cmd',
        state: 'ERROR',
        error: 'boom',
      }),
    ]);
    const res = readJobEventTimeline(file);
    const tools = res.items.filter((i) => i.kind === 'tool');
    assert.equal(tools.length, 3);
    assert.equal(tools[0].tool, 'read_file');
    assert.equal(tools[0].status, 'done');
    assert.equal(tools[0].output_preview, 'file body');
    assert.equal(tools[1].tool, 'grep_search', 'tool_info.name is the fallback label');
    assert.equal(tools[1].status, 'running');
    assert.equal(tools[2].status, 'error', 'state=ERROR marks the tool failed');
    assert.equal(tools[2].output_preview, 'boom', 'su.error is surfaced as the output');
    assert.deepEqual(
      res.items.filter((i) => i.kind === 'text').map((i) => i.text),
      ['Hello world']
    );
    assert.equal(res.streaming_text, 'Hello world');
    assert.equal(res.total_tool_calls, 3);
  });
});

test('B7 grok text data coalesces, tool updates honor in_progress, errors keep data', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'grok.events.jsonl');
    writeLines(file, [
      { type: 'text', data: 'Hello ' },
      { type: 'text', data: 'world!' },
      { type: 'tool_call', toolCallId: 'tc-1', toolName: 'read_file', rawInput: { path: 'a.mjs' } },
      { type: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress', rawOutput: 'partial' },
    ]);
    const running = readJobEventTimeline(file);
    assert.deepEqual(
      running.items.filter((i) => i.kind === 'text').map((i) => i.text),
      ['Hello world!']
    );
    assert.equal(running.streaming_text, 'Hello world!');
    const liveTool = running.items.find((i) => i.kind === 'tool');
    assert.equal(liveTool.tool, 'read_file');
    assert.equal(liveTool.input_preview, '{"path":"a.mjs"}');
    assert.equal(liveTool.status, 'running', 'in_progress must not be reported as done');

    fs.appendFileSync(
      file,
      JSON.stringify({ type: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' }) +
        '\n' +
        JSON.stringify({ type: 'error', data: 'quota exceeded' }) +
        '\n'
    );
    const settled = readJobEventTimeline(file);
    const doneTool = settled.items.find((i) => i.kind === 'tool');
    assert.equal(doneTool.status, 'done');
    assert.equal(doneTool.output_preview, 'partial');
    assert.equal(settled.items.find((i) => i.kind === 'error').text, 'quota exceeded');
  });
});

test('B7 claude tool_use counts a running tool before its result arrives', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'claude-live.events.jsonl'), [
      {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tu-9', name: 'Bash', input: { cmd: 'ls' } }],
        },
      },
    ]);
    const res = readJobEventTimeline(file);
    assert.equal(res.total_tool_calls, 1);
    assert.equal(res.items.find((i) => i.kind === 'tool').status, 'running');
  });
});

test('B8 an explicit byteOffset read never poisons the next full refresh', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'offset.events.jsonl');
    writeLines(file, [
      { type: 'thinking', text: 'first' },
      { type: 'text', text: 'second' },
    ]);
    const full = readJobEventTimeline(file);
    assert.equal(full.items.length, 2);
    fs.appendFileSync(file, `${JSON.stringify({ type: 'text', text: 'third' })}\n`);
    const delta = readJobEventTimeline(file, { byteOffset: full.byte_offset });
    assert.deepEqual(
      delta.items.map((i) => i.text),
      ['third']
    );
    const refreshed = readJobEventTimeline(file);
    assert.deepEqual(
      refreshed.items.map((i) => i.text),
      ['first', 'second', 'third']
    );
  });
});

test('B8 maxItems never truncates the cached timeline for other caps', () => {
  withTempDir((tmp) => {
    const file = writeLines(
      path.join(tmp, 'cap-cache.events.jsonl'),
      Array.from({ length: 6 }, (_, i) => ({ type: 'text', text: `t${i}` }))
    );
    const small = readJobEventTimeline(file, { maxItems: 2 });
    assert.deepEqual(
      small.items.map((i) => i.text),
      ['t4', 't5']
    );
    const all = readJobEventTimeline(file, { maxItems: 250 });
    assert.equal(all.items.length, 6);
    all.items.push({ kind: 'text', text: 'injected' });
    const again = readJobEventTimeline(file, { maxItems: 2 });
    assert.deepEqual(
      again.items.map((i) => i.text),
      ['t4', 't5'],
      'returned items must be a copy and other caps must stay intact'
    );
  });
});

test('64 KiB reads split every interior UTF-8 byte and the CRLF pair', (t) => {
  const prevBackend = process.env.BRAID_CORE_BACKEND;
  process.env.BRAID_CORE_BACKEND = 'js';
  try {
    withTempDir((tmp) => {
      const file = path.join(tmp, 'chunks.jsonl');
      const size = 64 * 1024;
      const prefix = '{"type":"text","text":"';
      let data = '';
      const expected = [];
      for (const char of ['中', '🥝']) {
        for (let cut = 1; cut < Buffer.byteLength(char); cut++) {
          const padding = size - (Buffer.byteLength(data) % size) - prefix.length - cut;
          data += `${' '.repeat(padding)}${prefix}${char}"}\n`;
          expected.push(char);
        }
      }
      const last = `${prefix}跨块"}\r`;
      const end = (expected.length + 3) * size;
      data += ' '.repeat(end - Buffer.byteLength(data + last)) + last + '\n';
      fs.writeFileSync(file, data);
      const reads = t.mock.method(fs, 'readSync');
      const result = readJobEventTimeline(file);
      assert.ok(reads.mock.calls.length >= end / size + 1);
      assert.ok(reads.mock.calls.every((call) => call.arguments[3] <= size));
      assert.deepEqual(
        result.items.map((item) => item.text),
        [...expected, '跨块']
      );
      assert.equal(result.byte_offset, end + 1);
    });
  } finally {
    if (prevBackend === undefined) delete process.env.BRAID_CORE_BACKEND;
    else process.env.BRAID_CORE_BACKEND = prevBackend;
  }
});

test('bad bytes advance to LF, but a multi-chunk tail waits for the entire UTF-8 line', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'tail.jsonl'), [{ type: 'text', text: 'first' }]);
    fs.appendFileSync(file, '{bad json}\r\n');
    fs.appendFileSync(file, Buffer.from([0xff, 10]));
    const offset = fs.statSync(file).size;
    const row = Buffer.from(' '.repeat(150000) + '{"type":"thinking","text":"🌱"}\r\n');
    const cut = row.indexOf('🌱') + 2;
    fs.appendFileSync(file, row.subarray(0, cut));
    const before = readJobEventTimeline(file);
    assert.equal(before.byte_offset, offset);
    assert.equal(before.items.length, 1);
    fs.appendFileSync(file, row.subarray(cut, -1));
    assert.deepEqual(readJobEventTimeline(file), before);
    fs.appendFileSync(file, '\n');
    const after = readJobEventTimeline(file);
    assert.equal(after.byte_offset, offset + row.length);
    assert.equal(after.items.at(-1).text, '🌱');
    assert.equal(after.total_thinking, 1);
    assert.deepEqual(readJobEventTimeline(file), after);
  });
});

test('rotation, truncation and equal-size rewrites invalidate a cache with a tail', () => {
  withTempDir((tmp) => {
    const file = path.join(tmp, 'replace.jsonl');
    const replace = (text) => fs.writeFileSync(file, `{"type":"text","text":"${text}"}\n{`);
    replace('a');
    assert.equal(readJobEventTimeline(file).streaming_text, 'a');
    replace('b');
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    assert.equal(readJobEventTimeline(file).streaming_text, 'b');
    fs.renameSync(file, `${file}.old`);
    replace('rotated');
    assert.equal(readJobEventTimeline(file).streaming_text, 'rotated');
    replace('x');
    assert.equal(readJobEventTimeline(file).streaming_text, 'x');
    fs.truncateSync(file);
    assert.deepEqual(readJobEventTimeline(file), readJobEventTimeline(undefined));
  });
});

test('an I/O failure after a decoded chunk cannot double-count the next refresh', (t) => {
  const prevBackend = process.env.BRAID_CORE_BACKEND;
  process.env.BRAID_CORE_BACKEND = 'js';
  try {
    withTempDir((tmp) => {
      const file = writeLines(path.join(tmp, 'retry.jsonl'), [{ type: 'thinking', text: 'a' }]);
      const offset = readJobEventTimeline(file).byte_offset;
      fs.appendFileSync(file, '{"type":"thinking","text":"b"}\n' + ' '.repeat(70000) + '\n');
      const read = fs.readSync;
      const reads = t.mock.method(fs, 'readSync', (...args) => {
        if (args[4] > offset) throw new Error('read interrupted');
        return read(...args);
      });
      assert.deepEqual(readJobEventTimeline(file), readJobEventTimeline(undefined));
      reads.mock.restore();
      assert.equal(readJobEventTimeline(file).total_thinking, 2);
    });
  } finally {
    if (prevBackend === undefined) delete process.env.BRAID_CORE_BACKEND;
    else process.env.BRAID_CORE_BACKEND = prevBackend;
  }
});

test('append, delta and independent windows keep exact counts, telemetry and timing', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'append.jsonl'), [{ type: 'text', text: 'start' }]);
    const small = () => readJobEventTimeline(file, { maxItems: 1 });
    let full = readJobEventTimeline(file);
    for (let i = 0; i < 130; i++) {
      const id = `t${i}`;
      const events = [
        { type: 'thinking', text: id },
        { type: 'tool_call', id, tool: 'read', ts: i * 10 },
        { type: 'tool_result', id, result: 'ok', ts: i * 10 + 5 },
        { type: 'usage', usage: { output_tokens: 1 } },
      ];
      fs.appendFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      const delta = readJobEventTimeline(file, { byteOffset: full.byte_offset });
      assert.equal(delta.items.length, 2);
      assert.equal(delta.total_tool_calls, 1);
      assert.equal(delta.telemetry.partial, true);
      assert.deepEqual(delta.timing_ms, { tool_ms: 0, tool_samples: 0 });
      assert.deepEqual(small().items, delta.items.slice(-1));
      full = readJobEventTimeline(file);
      assert.equal(full.byte_offset, delta.byte_offset);
      assert.equal(full.total_tool_calls, i + 1);
      assert.equal(full.total_thinking, i + 1);
      assert.equal(full.telemetry.usage.output_tokens, i + 1);
      assert.deepEqual(full.timing_ms, { tool_ms: (i + 1) * 5, tool_samples: i + 1 });
    }
    full.timing_ms.tool_ms = 0;
    assert.equal(readJobEventTimeline(file).timing_ms.tool_ms, 650);
    assert.equal(full.truncated, true);
    assert.equal(full.items.length, 250);
    assert.equal(full.items[0].text, 't5');
    assert.equal(full.items.at(-1).id, 't129');
    assert.equal(full.streaming_text, 'start');
    assert.equal(small().total_tool_calls, 130);
  });
});

test('late closes and reconnect replays update hidden tools without re-inserting them', () => {
  withTempDir((tmp) => {
    const thought = { type: 'item.completed', item: { type: 'reasoning', id: 'r', text: 'plan' } };
    const file = writeLines(path.join(tmp, 'late.jsonl'), [
      thought,
      { type: 'tool_call', id: 'a', tool: 'read', input: 'file', ts: 10 },
      { type: 'tool_call', id: 'b', tool: 'write', ts: 20 },
    ]);
    const refresh = (...events) => {
      for (const event of events) fs.appendFileSync(file, `${JSON.stringify(event)}\n`);
      return readJobEventTimeline(file, { maxItems: 1 });
    };
    assert.equal(refresh().active_tool.name, 'write');
    const close = { type: 'tool_result', id: 'a', ts: 30, result: 'ok' };
    assert.equal(refresh(close).active_tool.name, 'write');
    const retry = refresh(
      { type: 'tool_result', id: 'b', ts: 40 },
      { type: 'error', message: 'Reconnecting 2/5' }
    );
    assert.equal(retry.reconnect_attempt, 2);
    const resumed = refresh(thought, { type: 'tool_call_update', id: 'a', status: 'in_progress' });
    assert.deepEqual(resumed.active_tool, { name: 'read', summary: 'file' });
    assert.equal(resumed.reconnect_attempt, 0);
    const end = refresh(close, close);
    assert.equal(end.active_tool, null);
    assert.deepEqual(end.items, retry.items);
    assert.equal(end.total_thinking, 1);
    assert.equal(end.total_tool_calls, 2);
    assert.deepEqual(end.timing_ms, { tool_ms: 30, tool_samples: 2 });
  });
});

test('normalizer retains only visible tools and pending calls across thousands of closes', () => {
  const state = {
    items: [],
    maxItems: 8,
    toolIndex: new Map(),
    countedToolIds: new Set(),
    totalToolCalls: 0,
    toolTiming: new Map(),
  };
  const longText = '中🥝'.repeat(1000);
  dispatchEvent({ type: 'tool_call', id: 'pending', tool: longText, input: longText }, state);
  const active = state.activeTool;
  for (let i = 0; i < 5000; i++) {
    const id = `call-${i}`;
    dispatchEvent({ type: 'tool_call', id }, state);
    dispatchEvent({ type: 'tool_result', id, isError: i % 2 === 0 }, state);
    assert.ok(state.items.length <= state.maxItems);
    assert.ok(state.toolIndex.size <= state.maxItems + 1);
  }
  assert.equal(state.toolIndex.get('pending').status, 'running');
  dispatchEvent({ type: 'tool_result', id: 'pending', result: longText }, state);
  assert.ok(!state.toolIndex.has('pending'));
  dispatchEvent({ type: 'tool_call_update', id: 'pending', status: 'in_progress' }, state);
  assert.deepEqual(state.activeTool, active);
  dispatchEvent({ type: 'tool_result', id: 'pending' }, state);
  dispatchEvent({ type: 'tool_result', id: 'call-0' }, state);
  assert.equal(state.totalToolCalls, 5001);
  assert.equal(state.countedToolIds.size, 5001);
  assert.deepEqual([...state.toolIndex.values()], state.items);
  for (const record of state.toolTiming.values()) {
    assert.ok(!('output_preview' in record));
    assert.ok(!('input_preview' in record));
  }
});

// ---------------------------------------------------------------------------
// Part 2: Workbench Inspector live-stream rendering.
// ---------------------------------------------------------------------------

const ALL_ENABLED = { agy: true, codex: true, claude: true, dsh: true, grok: true, flow: true };

function buildRunningTimeline() {
  return {
    items: [
      { kind: 'thinking', text: 'Planning the refactor.', ts: null },
      { kind: 'text', text: 'Reading the sources.', ts: null },
      {
        kind: 'tool',
        id: 'c1',
        tool: 'read',
        status: 'done',
        input_preview: 'src/a.mjs',
        output_preview: 'ok',
        ts: null,
      },
      {
        kind: 'tool',
        id: 'c2',
        tool: 'pwsh',
        status: 'running',
        input_preview: 'npm test',
        output_preview: '',
        ts: null,
      },
      { kind: 'thinking', text: 'Now editing.', ts: null },
    ],
    total_tool_calls: 219,
    total_thinking: 32,
    streaming_text: 'Reading the sources.',
    byte_offset: 4096,
    truncated: true,
  };
}

test('workbench inspector renders the live stream for a running job with a timeline', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const runningJob = {
      id: 'dsh-run-1',
      target: 'dsh',
      status: 'running',
      caller_match: true,
      started_at: '2026-12-05T14:56:05Z',
      prompt_preview: 'Long running delegation',
    };
    const adapter = {
      host: 'dsh',
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        jobs: [runningJob],
        session_titles: {},
      }),
      fetchDetail: async () => ({
        ok: true,
        prompt: 'Long running delegation',
        result_text: '',
        progress: { activities: [], touched_files: [] },
        timeline: buildRunningTimeline(),
      }),
      getSettings: async () => ({
        ok: true,
        config: { ui: {}, timeouts: {}, maxRetainedJobs: 50 },
        config_path: '/cfg.json',
        enabled_agents: ALL_ENABLED,
        targets: {},
      }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    };
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    // The live stream renders instead of the "waiting for output" placeholder.
    const live = container.querySelector('.braid-live-stream');
    assert.ok(live, 'expected a live stream view');
    const text = collectText(container);
    assert.doesNotMatch(text, /正在等待目标助手输出…|Waiting for target output…/);

    // Thinking blocks, assistant text and tool pills all render.
    assert.equal(container.querySelectorAll('.braid-live-thinking').length, 2);
    assert.match(
      collectText(container.querySelector('.braid-live-thinking')),
      /Planning the refactor/
    );
    assert.match(text, /Reading the sources\./);
    const tools = container.querySelectorAll('.braid-live-tool');
    assert.equal(tools.length, 2);
    assert.ok(tools[0].classList.contains('is-done'));
    assert.ok(tools[1].classList.contains('is-running'));
    assert.match(collectText(tools[0]), /read|读取/i);

    // Real tool-call total (219), not the 5-activity progress.json cap.
    assert.match(text, /219 次工具调用|219 tool calls/);

    // The single Claude-style fold head carries the live status and its pulsing dot.
    const head = container.querySelector('.braid-live-head');
    assert.ok(head, 'expected the folded process head');
    assert.ok(head.querySelector('.braid-live-head-dot'), 'running jobs show a pulsing status dot');
    assert.match(collectText(head), /执行中|Running/);
    assert.equal(container.querySelector('.braid-live-stream-foot'), null, 'no duplicate footer');

    wbInst.destroy();
  });
});

test('workbench labels cli dispatches distinctly from legacy tasks', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const adapter = {
      host: 'dsh',
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        jobs: [
          {
            id: 'cli-1',
            target: 'dsh',
            status: 'done',
            caller_host: 'cli',
            caller_session_id: null,
            started_at: '2026-12-05T10:00:00Z',
            prompt_preview: 'Shell dispatch',
          },
          {
            id: 'legacy-1',
            target: 'codex',
            status: 'done',
            started_at: '2026-12-04T10:00:00Z',
            prompt_preview: 'Old job',
          },
        ],
        session_titles: {},
      }),
      fetchDetail: async () => ({ ok: true }),
      getSettings: async () => ({
        ok: true,
        config: { ui: {}, timeouts: {}, maxRetainedJobs: 50 },
        config_path: '/cfg.json',
        enabled_agents: ALL_ENABLED,
        targets: {},
      }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    };
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    const cliGroup = container.querySelector('[data-parent-session="__cli__"]');
    const legacyGroup = container.querySelector('[data-parent-session="__legacy__"]');
    assert.ok(cliGroup, 'expected a __cli__ session group');
    assert.ok(legacyGroup, 'expected a __legacy__ session group');
    const cliText = collectText(cliGroup);
    assert.match(cliText, /命令行派发|CLI Dispatches/);
    assert.doesNotMatch(cliText, /历史任务（来源未记录）|Legacy \(unrecorded origin\)/);
    assert.match(collectText(legacyGroup), /历史任务（来源未记录）|Legacy \(unrecorded origin\)/);

    wbInst.destroy();
  });
});

test('workbench trace tab shows the full normalized timeline for a finished job', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const doneJob = {
      id: 'dsh-done-1',
      target: 'dsh',
      status: 'done',
      caller_match: true,
      started_at: '2026-12-05T14:56:05Z',
      finished_at: '2026-12-05T15:20:05Z',
      prompt_preview: 'Finished delegation',
    };
    const adapter = {
      host: 'dsh',
      fetchBoard: async () => ({
        workspace: '/repo/braid',
        jobs: [doneJob],
        session_titles: {},
      }),
      fetchDetail: async () => ({
        ok: true,
        prompt: 'Finished delegation',
        result_text: '## Done',
        progress: { activities: [{ tool: 'read', detail: 'a.mjs' }], touched_files: [] },
        timeline: buildRunningTimeline(),
      }),
      getSettings: async () => ({
        ok: true,
        config: { ui: {}, timeouts: {}, maxRetainedJobs: 50 },
        config_path: '/cfg.json',
        enabled_agents: ALL_ENABLED,
        targets: {},
      }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
    };
    const wbInst = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    container.querySelector('[data-ins-tab="trace"]').click();
    await flushMicrotasks();

    const trace = container.querySelector('.braid-ins-trace');
    assert.ok(trace);
    assert.equal(trace.querySelectorAll('.braid-live-thinking').length, 2);
    assert.equal(trace.querySelectorAll('.braid-live-tool').length, 2);

    wbInst.destroy();
  });
});
