import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const drivers = ['agy', 'codex', 'claude', 'dsh', 'grok'];
const MiB = 1024 ** 2;
const turnBytes = 4096;
const quick = process.argv.includes('--quick');
const warmup = quick ? 1 : 3;
const runs = quick ? 2 : 20;
const count = warmup + runs;
const usage = { input_tokens: 320, output_tokens: 80 };
const output = '@OUTPUT@';
const rows = Array.from(
  { length: 80 },
  (_, i) => `case ${i}: check incremental timeline offsets;`
).join(' ');
const intro = '检查时间线：';
const detail = 'The tool finished and the next read resumes at a complete UTF-8 line. '.repeat(12);
const reply = intro + detail;

function driverAt(driver, i) {
  return driver === 'mix' ? drivers[i % drivers.length] : driver;
}

// Each dialect starts with a standalone thinking event, also used for single-line appends.
function events(driver, i, short = false) {
  const id = `${driver}-${i}`;
  const thought = short ? '' : ' Check the reader and the tool timings.'.repeat(8);
  const text = `Inspect fixture ${i}.${thought}`;
  const input = { path: `reports/${i}.txt` };
  const tokens = { type: 'usage', usage };
  if (driver === 'agy') {
    const step = (step_update) => ({ event: 'step_update', step_update });
    const tool = { step_type: 'tool', step_index: i, tool_name: 'read_file' };
    return [
      step({ step_type: 'thinking', text_delta: text }),
      step({ ...tool, state: 'ACTIVE', tool_info: { parameters: input } }),
      step({ ...tool, state: 'DONE', tool_info: { output } }),
      step({ step_type: 'agent_response', text_delta: intro }),
      step({ step_type: 'agent_response', text_delta: detail }),
      tokens,
      { event: 'result', result: { status: 'OK', stats: usage } },
    ];
  }
  if (driver === 'codex') {
    const item = { type: 'command_execution', id, command: `cat ${input.path}` };
    return [
      { type: 'item.completed', item: { type: 'reasoning', id: `r-${i}`, text } },
      { type: 'item.started', item: { ...item, status: 'in_progress' } },
      {
        type: 'item.completed',
        item: { ...item, status: 'completed', aggregated_output: output, exit_code: 0 },
      },
      { type: 'item.completed', item: { type: 'agent_message', id: `m-${i}`, text: reply } },
      tokens,
      { type: 'turn.completed', usage },
    ];
  }
  if (driver === 'claude') {
    const assistant = (block) => ({ type: 'assistant', message: { content: [block] } });
    const result = { type: 'tool_result', tool_use_id: id, content: output, is_error: false };
    return [
      assistant({ type: 'thinking', thinking: text }),
      assistant({ type: 'tool_use', id, name: 'Read', input: { file_path: input.path } }),
      { type: 'user', message: { content: [result] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: reply }], usage } },
      { type: 'result', subtype: 'success', is_error: false, usage },
    ];
  }
  if (driver === 'dsh') {
    return [
      { type: 'thinking', text },
      { type: 'tool_call', id, name: 'read_file', input },
      { type: 'tool_result', id, output },
      { type: 'text', delta: intro },
      { type: 'text', delta: detail },
      { type: 'status', phase: 'step_end', usage: { inputTokens: 320, outputTokens: 80 } },
      { type: 'final', usage },
    ];
  }
  assert.equal(driver, 'grok');
  return [
    { type: 'thinking', data: text },
    { type: 'tool_call', toolCallId: id, toolName: 'read_file', rawInput: input },
    { type: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: output },
    { type: 'text', data: intro },
    { type: 'text', data: detail },
    tokens,
    { type: 'end', stopReason: 'end_turn', usage },
  ];
}

function line(event, i, j = 0) {
  const braid_ts = 1_800_000_000_000 + i * 1000 + j * 10;
  return JSON.stringify({ ...event, braid_ts }) + '\n';
}

function generate({ file, driver, turns }) {
  const retry = { type: 'error', message: 'Reconnecting 2/5' };
  let chunk = '';
  for (let i = 0; i < turns; i++) {
    const batch = events(driverAt(driver, i), i);
    if (i % 13 === 0) batch.unshift(retry);
    if (i === turns - 1) batch[batch.length - 1] = retry;
    const bad = i % 97 === 0 ? '{broken\n' : '';
    const raw = bad + batch.map((event, j) => line(event, i, j)).join('');
    // Size real tool output, not skipped lines or JSON whitespace. Rows are unescaped ASCII.
    const size = turnBytes - Buffer.byteLength(raw) + output.length;
    assert.ok(size > 320 && size <= rows.length);
    chunk += raw.replace(output, rows.slice(0, size));
    if ((i + 1) % 64 === 0 || i + 1 === turns) {
      appendFileSync(file, chunk);
      chunk = '';
    }
  }
  assert.equal(statSync(file).size, turns * turnBytes);
}

function verify(result, turns, offset, appended = 0) {
  assert.equal(result.byte_offset, offset);
  assert.equal(result.total_tool_calls, turns);
  assert.equal(result.total_thinking, turns + appended);
  assert.equal(result.telemetry.usage.steps, turns);
  assert.equal(result.telemetry.usage.output_tokens, turns * 80);
  assert.equal(result.timing_ms.tool_samples, turns);
  assert.equal(result.timing_ms.tool_ms, turns * 10);
  assert.equal(result.items.length, Math.min(250, turns * 3 + appended));
  assert.equal(result.truncated, turns * 3 + appended > 250);
  assert.equal(result.streaming_text, reply);
  assert.equal(result.live_state, appended ? 'thinking' : 'reconnecting');
  assert.equal(result.reconnect_attempt, appended ? 0 : 2);
  const tool = result.items.at(-2 - appended);
  assert.equal(tool.status, 'done');
  assert.ok(tool.input_preview && tool.output_preview.startsWith('case 0:'));
}

function measureHot(read, file, driver, turns) {
  const hitMs = [];
  const offsetMs = [];
  const refreshMs = [];
  let offset = turns * turnBytes;
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const hit = read(file);
    hitMs.push(performance.now() - start);
    verify(hit, turns, offset);
  }
  for (let i = 0; i < count; i++) {
    const event = events(driverAt(driver, turns + i), turns + i, true)[0];
    const suffix = line(event, turns + i);
    const next = offset + Buffer.byteLength(suffix);
    appendFileSync(file, suffix);
    // Both paths consume the same new line. Alternate which path pays the first file access.
    for (const delta of i % 2 ? [true, false] : [false, true]) {
      const options = delta ? { byteOffset: offset } : undefined;
      const start = performance.now();
      const result = read(file, options);
      const elapsed = performance.now() - start;
      if (delta) {
        offsetMs.push(elapsed);
        assert.equal(result.byte_offset, next);
        assert.equal(result.items.length, 1);
        assert.equal(result.total_thinking, 1);
        assert.equal(result.telemetry.partial, true);
        assert.deepEqual(result.timing_ms, { tool_ms: 0, tool_samples: 0 });
      } else {
        refreshMs.push(elapsed);
        verify(result, turns, next, i + 1);
      }
      assert.ok(result.items.at(-1).text.startsWith(`Inspect fixture ${turns + i}.`));
    }
    offset = next;
  }
  if (turns * turnBytes <= 65536) assert.ok(offset <= 65536);
  return { hitMs, offsetMs, refreshMs };
}

async function worker(file, driver, turns, hot) {
  const bootMs = performance.now();
  const { readJobEventTimeline: read } = await import('../../src/job-events-stream.mjs');
  const start = performance.now();
  const result = read(file);
  const firstMs = performance.now() - start;
  const rssKiB = process.memoryUsage().rss / 1024;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  process.send({ bootMs, loadMs: start - bootMs, firstMs, peakMiB, rssKiB });
  if (process.platform === 'win32') assert.ok(peakMiB * 1024 >= rssKiB);
  verify(result, turns, turns * turnBytes);
  if (hot) process.send(measureHot(read, file, driver, turns));
}

function firstRead({ file, driver, turns, samples }, hot) {
  const args = ['--worker', file, driver, String(turns)];
  if (quick) args.push('--quick');
  if (hot) args.push('--hot');
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = fork(process.argv[1], args, { windowsHide: true, execArgv: [] });
    child.on('message', (data) => {
      if (data.hitMs) {
        Object.assign(samples, data);
        return;
      }
      data.totalMs = performance.now() - start;
      data.mibPerSec = (turns * turnBytes * 1000) / MiB / data.firstMs;
      for (const [key, value] of Object.entries(data)) (samples[key] ??= []).push(value);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${driver}/${turns}: worker exited ${signal || code}`));
    });
  });
}

function summarize(samples) {
  const stats = {};
  for (const [key, values] of Object.entries(samples)) {
    assert.equal(values.length, count);
    assert.ok(values.every((v) => Number.isFinite(v) && v > 0));
    const sorted = values.slice(warmup).sort((a, b) => a - b);
    stats[key] = {
      p50: (sorted[runs / 2 - 1] + sorted[runs / 2]) / 2,
      p90: sorted[Math.ceil(0.9 * runs) - 1],
      max: sorted.at(-1),
    };
  }
  return stats;
}

async function benchmark(dir) {
  process.env.BRAID_HOME = dir;
  process.env.BRAID_CONFIG_DIR = dir;
  const cases = [];
  for (const bytes of [60 * 1024, 50 * MiB, 100 * MiB]) {
    for (const driver of [...drivers, 'mix']) {
      const size = bytes < MiB ? '60KiB' : `${bytes / MiB}MiB`;
      const name = `${size}/${driver}`;
      const file = join(dir, `${size}-${driver}.jsonl`);
      const fixture = { name, file, driver, turns: bytes / turnBytes, samples: {} };
      generate(fixture);
      cases.push(fixture);
    }
  }
  for (let round = 0; round < count; round++) {
    for (const fixture of round % 2 ? [...cases].reverse() : cases) {
      if (process.exitCode) throw new Error('Benchmark interrupted');
      await firstRead(fixture, round + 1 === count);
    }
  }
  return cases.map(({ name, turns, samples }) => {
    assert.equal(Object.keys(samples).length, 10);
    for (const values of Object.values(samples)) {
      for (let i = 0; i < count; i++) values[i] = Number(values[i].toFixed(6));
    }
    return { name, bytes: turns * turnBytes, samples, stats: summarize(samples) };
  });
}

function report(cases) {
  console.log(`warmup=${warmup}, runs=${runs}; p50/p90/max`);
  for (const [digits, ...keys] of [
    [2, 'firstMs', 'mibPerSec', 'peakMiB'],
    [2, 'bootMs', 'loadMs', 'totalMs'],
    [4, 'hitMs', 'offsetMs', 'refreshMs'],
  ]) {
    console.log(`\n<!-- prettier-ignore -->\n| case | ${keys.join(' | ')} |`);
    console.log('| --- | --- | --- | --- |');
    for (const { name, stats } of cases) {
      const cells = keys.map((key) =>
        Object.values(stats[key])
          .map((x) => x.toFixed(digits))
          .join('/')
      );
      console.log(`| ${name} | ${cells.join(' | ')} |`);
    }
  }
  const raw = cases.map(({ name, samples }) => {
    const fields = Object.entries(samples).map(([key, values]) => {
      const lines = [];
      for (let i = 0; i < count; i += 6) lines.push(values.slice(i, i + 6).join(', '));
      return `    "${key}": [\n      ${lines.join(',\n      ')}\n    ]`;
    });
    return `  "${name}": {\n${fields.join(',\n')}\n  }`;
  });
  console.log('\n<details>\n<summary>Raw samples (warmups first)</summary>');
  console.log('\n<!-- prettier-ignore -->\n```json\n{');
  console.log(raw.join(',\n'));
  console.log('}\n```\n\n</details>');
}

if (process.send && process.argv[2] === '--worker') {
  const [, , , file, driver, turns] = process.argv;
  await worker(file, driver, Number(turns), process.argv.includes('--hot'));
} else {
  assert.ok(process.argv.slice(2).every((arg) => ['--quick', '--json'].includes(arg)));
  process.once('SIGINT', () => (process.exitCode = 130));
  process.once('SIGTERM', () => (process.exitCode = 143));
  const dir = mkdtempSync(join(os.tmpdir(), 'braid-p0-events-'));
  try {
    const cases = await benchmark(dir);
    if (process.argv.includes('--json')) console.log(JSON.stringify({ warmup, runs, cases }));
    else report(cases);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
