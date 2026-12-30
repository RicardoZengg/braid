// Compare complete, ordered snapshots from the P1 reader and the isolated Rust test probe.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bench = process.argv.includes('--bench');
const quick = process.argv.includes('--quick');
const tmpBase = join(root, 'rust', 'target', 'tmp');
fs.mkdirSync(tmpBase, { recursive: true });
const dir = fs.mkdtempSync(join(tmpBase, 'braid-p2-events-'));
const MiB = 1024 ** 2;
const opts = { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * MiB };

function build() {
  const args = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '--release',
    '-p',
    'braid-core',
    '--test',
    'events_probe',
    '--no-run',
    '--message-format=json',
  ];
  const lines = execFileSync('cargo', args, opts).trim().split('\n');
  const probe = lines.map((s) => JSON.parse(s)).find((m) => m.executable);
  assert.ok(probe);
  return probe.executable;
}

function run(binary, test, env) {
  const args = ['--ignored', '--exact', test, '--nocapture', '--quiet'];
  const output = execFileSync(binary, args, { ...opts, env: { ...process.env, ...env } });
  return output
    .split(/\r?\n/)
    .filter((s) => s.startsWith('P2 '))
    .map((s) => JSON.parse(s.slice(3)));
}

// The frozen benchmark is an executable, not a library. Load only its local
// generator and assertions, never its worker/CLI or a modified on-disk copy.
async function fixtures() {
  const source = fs.readFileSync(new URL('./p0-events-bench.mjs', import.meta.url), 'utf8');
  const end = source.indexOf('function measureHot(');
  assert.ok(end > 0);
  const code = source.slice(0, end) + 'export { generate, verify, line, events, drivers };';
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

function parity(binary, p0) {
  const plan = [];
  const expected = [];
  const file = join(dir, 'js.jsonl');
  function write(op, data) {
    const i = plan.length;
    fs.writeFileSync(join(dir, String(i)), data);
    if (op === 'rotate') fs.renameSync(file, `${file}.${i}`);
    if (op === 'append') fs.appendFileSync(file, data);
    else fs.writeFileSync(file, data);
    if (op === 'replace') fs.utimesSync(file, 1700000000, 1700000000 + i);
    plan.push({ op });
  }
  function check(cap, offset) {
    const out = readJobEventTimeline(file, { maxItems: cap, byteOffset: offset });
    expected.push(structuredClone(out));
    plan.push({ op: 'read', cap, offset });
    return out.byte_offset;
  }
  const append = (...events) =>
    write('append', events.map((e) => JSON.stringify(e) + '\n').join(''));
  check();
  write('replace', '');
  check();
  check(1, 123);
  for (const driver of [...p0.drivers, 'mix']) {
    const sample = join(dir, driver);
    p0.generate({ file: sample, driver, turns: 15 });
    write('rotate', fs.readFileSync(sample));
    check();
    check(1);
    check(5, 4096);
  }

  const prefix = '{"type":"text","text":"';
  let chunks = '';
  for (const char of ['中', '🥝']) {
    for (let cut = 1; cut < Buffer.byteLength(char); cut++) {
      const pad = 65536 - (Buffer.byteLength(chunks) % 65536) - prefix.length - cut;
      chunks += `${' '.repeat(pad)}${prefix}${char}"}\n`;
    }
  }
  chunks += ' '.repeat(8 * 65536 - Buffer.byteLength(chunks + prefix + '末"}\r'));
  // P1 treats a larger write on the same inode as append; touch that case
  // separately before starting the independent 64 KiB boundary fixture.
  write('replace', ' '.repeat(65536) + prefix + 'growth"}\n');
  check();
  write('rotate', chunks + prefix + '末"}\r\n{bad\n');
  write('append', Buffer.from([255, 10]));
  const offset = check();
  const tail = Buffer.from(' '.repeat(150000) + prefix + '🌱"}\r\n');
  const cut = tail.indexOf('🌱') + 2;
  write('append', tail.subarray(0, cut));
  check();
  write('append', tail.subarray(cut, -1));
  check();
  write('append', '\n');
  check();
  check(1, offset);
  for (const text of ['a', 'b', 'rotated', 'z']) {
    write(text === 'rotated' ? 'rotate' : 'replace', `${prefix}${text}"}\n{`);
    check();
  }
  write('replace', '');
  check();

  const thought = { type: 'item.started', item: { type: 'reasoning', id: 'r', text: 'plan' } };
  const close = { type: 'tool_result', id: 'a', ts: 30, result: 'ok' };
  const cases = [
    thought,
    { type: 'tool_call', id: 'a', tool: 'read', input: { z: 1, a: true }, ts: 10 },
    { type: 'tool_call', id: 'b', tool: 'write', ts: 20 },
    close,
    { type: 'tool_result', id: 'b', ts: 40 },
    { type: 'error', error: { message: 'Reconnecting 2/5' } },
    { type: 'system', detail: 'ECONNRESET (attempt 4)' },
    { status: 'RETRYING', retryCount: '6' },
    { retryable: true },
    thought,
    { type: 'tool_call_update', id: 'a', status: 'in_progress' },
    close,
    close,
    { type: 'error', data: 'quota' },
    { type: 'status', message: 'retry 8/5' },
    { type: 'retry', retry_attempt: '0x4' },
    { type: 'error', reason: 'stream disconnected 2 / 3' },
    { type: 'error', detail: '503', attempt: 1.9 },
    { type: 'text', data: '\ud83e\ue000' },
    { type: 'text', data: '中🥝'.repeat(20000) },
    { type: 'text', data: 'delta' },
    { type: 'tool_call', id: 22, input: { path: '\ud83e', number: 1e-6, key: '\ue000' } },
    { type: 'tool_result', id: 22, output: 'one\n--Access_Token=demo\nthree' },
    { type: 'tool_call', id: 23, input: 'paſſword: demo\napi_Key=demo' },
    { type: 'tool_result', id: 23, result: 'Authorization: Bearer demo' },
    { type: 'item.started', item: { type: 'reasoning', id: 'ts', ts: 22 }, ts: 21 },
    { type: 'item.completed', item: { type: 'reasoning', id: 'ts', ts: 24 }, ts: 23 },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu', name: 'Read' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu' }] } },
    { event: 'step_update', step_update: { step_type: 'tool', state: 'FAILED', error: 'no' } },
    { event: 'result', result: { status: 'OK' } },
    { type: 'thinking', text: 'x'.repeat(1198) + '🥝ab' },
    { type: 'text', text: 'a🥝' + 'b'.repeat(1998) },
    { type: 'tool/call', name: '中🥝'.repeat(60), input: 'p'.repeat(118) + '🥝ab' },
    { type: 'tool/result', content: 'example --password demo\nnext', is_error: true },
    { type: 'item.completed', item: { type: 'command_execution', exit_code: 3, result: 'err' } },
    { type: 'item.updated', item: { id: 'm', type: 'mcp_tool_call', tool: 'x', server: 's' } },
    { type: 'item.completed', item: { id: 'c', type: 'collab_tool_call', status: 'declined' } },
    { type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: 'x' }] } },
    { type: 'item.started', item: { id: 'w', type: 'web_search', query: 'example' } },
    { event: 'tool_call', tool_call_id: 'job', rawInput: { z: 1, a: 2, token: 'demo' } },
    { event: 'tool_result', tool_call_id: 'job', status: 'cancelled' },
    { event: 'delta', text: '内容' },
    { type: 'usage', inputTokens: 70, cachedTokens: 5, timestamp: '2026-12-30T00:00:00Z' },
    { type: 'usage', usage: { completion_tokens: 3 }, time: '2026-12-30T08:00:01.234+08:00' },
    { type: 'usage', ts: 'invalid', cache_read_input_tokens: 10, cache_creation_input_tokens: 2 },
    { type: 'usage', ts: 1, cached_input_tokens: 4, input_tokens: 10 },
    { type: 'end', stopReason: 'end_turn' },
  ];
  for (const event of cases) {
    append(event);
    check(1);
    check();
  }
  write('rotate', `${prefix}start"}\n`);
  let cursor = check();
  for (let i = 0; i < 130; i++) {
    const id = `call-${i}`;
    append(
      { type: 'thinking', text: id },
      { type: 'tool_call', id, tool: 'read', ts: i * 10 },
      { type: 'tool_result', id, ts: i * 10 + 5 },
      { type: 'usage', ts: i * 10 + 7, usage: { output_tokens: 1 } }
    );
    check(undefined, cursor);
    check(1);
    cursor = check();
  }
  write('rotate', '{"type":"tool_call","id":"pending","name":"read"}\n');
  for (let batch = 0; batch < 10; batch++) {
    const events = [];
    for (let i = 0; i < 500; i++) {
      const id = `${batch}-${i}`;
      events.push({ type: 'tool_call', id }, { type: 'tool_result', id, isError: i % 2 === 0 });
    }
    append(...events);
    check(8);
  }
  append({ type: 'tool_result', id: 'pending' }, { type: 'tool_call_update', id: 'pending' });
  check(8);
  append({ type: 'tool_result', id: 'pending' }, { type: 'tool_result', id: '0-0' });
  check(8);
  fs.writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
  const actual = run(binary, 'replay', { P2_EVENTS_DIR: dir });
  assert.equal(actual.length, expected.length);
  actual.forEach((out, i) => assert.deepEqual(out, expected[i], `snapshot ${i + 1}`));
  console.log(`${actual.length} JS/Rust snapshots: 0 differences`);
}

function measure(binary, p0) {
  const warmup = quick ? 1 : 3;
  const runs = quick ? 2 : 20;
  const cases = [60 * 1024, 50 * MiB, 100 * MiB].map((bytes) => {
    const file = join(dir, `${bytes}.jsonl`);
    const turns = bytes / 4096;
    p0.generate({ file, driver: 'mix', turns });
    const js = readJobEventTimeline(file);
    p0.verify(js, turns, bytes);
    const lines = Array.from({ length: warmup + runs }, (_, i) => {
      const index = turns + i;
      const driver = p0.drivers[index % p0.drivers.length];
      return p0.line(p0.events(driver, index, true)[0], index);
    }).join('');
    return { file, bytes, js, lines, samples: [] };
  });
  for (let i = 0; i < warmup + runs; i++) {
    for (const c of i % 2 ? [...cases].reverse() : cases) {
      const env = { P2_EVENTS_FILE: c.file, P2_RSS: '1', P2_HOT: undefined };
      if (i + 1 === warmup + runs) env.P2_HOT = c.lines;
      const [metrics, out, hot] = run(binary, 'benchmark', env);
      assert.deepEqual(out, c.js);
      metrics.mibPerSec = (c.bytes * 1000) / MiB / metrics.firstMs;
      c.samples.push(metrics);
      if (hot) {
        for (const [key, values] of Object.entries(hot)) {
          assert.equal(values.length, c.samples.length);
          values.forEach((value, j) => (c.samples[j][key] = value));
        }
      }
    }
  }
  for (const { bytes, samples } of cases) {
    console.log(`${bytes} bytes: ${warmup} warmups, ${runs} runs (p50/p90/max)`);
    for (const key of Object.keys(samples[0])) {
      const raw = samples.map((s) => s[key]);
      if (raw.includes(null)) continue;
      const v = raw.slice(warmup).sort((a, b) => a - b);
      const stats = [(v[runs / 2 - 1] + v[runs / 2]) / 2, v[Math.ceil(0.9 * runs) - 1], v.at(-1)];
      console.log(key, stats.map((n) => n.toFixed(4)).join('/'));
      if (process.argv.includes('--raw')) console.log(raw.map((n) => n.toFixed(5)).join(', '));
    }
  }
}

try {
  process.env.BRAID_HOME = dir;
  process.env.BRAID_CONFIG_DIR = dir;
  const binary = build();
  const p0 = await fixtures();
  parity(binary, p0);
  if (bench) measure(binary, p0);
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
