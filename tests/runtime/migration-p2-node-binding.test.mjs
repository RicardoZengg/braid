import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readJobEventTimeline as read } from '../../src/job-events-stream.mjs';
import { getNativeCoreStatus as status, resetNativeCoreForTest } from '../../src/native-core.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';

const addonPath = path.join(ROOT_DIR, 'rust', 'target', 'release', 'braid_node.node');
const requireAddon = process.env.BRAID_REQUIRE_RUST_NODE === '1';

// Capture fd 1, including native writes invisible to a process.stdout.write spy.
function assertStdout(source, env, { input, expected = '' } = {}) {
  const code = `import assert from 'node:assert/strict';\n${source}`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    input,
    windowsHide: true,
    env: { ...process.env, BRAID_CORE_BACKEND: undefined, BRAID_RUST_NODE_PATH: undefined, ...env },
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(child.stdout, expected);
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-node-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const eventsFile = path.join(dir, 'events.jsonl');
  const nodePath = path.join(dir, 'broken.node');
  fs.writeFileSync(eventsFile, '{"type":"thinking","text":"JS"}\n'.padStart(60 * 1024));
  fs.writeFileSync(nodePath, Buffer.from([0, 1, 2, 3]));
  return { eventsFile, nodePath };
}

// Stand in for the N-API exports without allowing the loader to execute .js files.
function fakeAddon(t, binding) {
  const { eventsFile, nodePath } = fixture(t);
  const require = createRequire(import.meta.url);
  const key = require.resolve(nodePath);
  require.cache[key] = { exports: binding, loaded: true };
  t.after(() => {
    delete require.cache[key];
    resetNativeCoreForTest();
  });
  return { eventsFile, nodePath };
}

test('JS never loads the addon; missing and corrupt addons fail closed without stdout', (t) => {
  const { eventsFile, nodePath } = fixture(t);
  assertStdout(
    `
      const original = process.dlopen;
      let loads = 0;
      process.dlopen = (...args) => { loads++; return original(...args); };
      const { readJobEventTimeline: read } = await import('./src/job-events-stream.mjs');
      const { getNativeCoreStatus: status } = await import('./src/native-core.mjs');
      const file = process.env.EVENTS_FILE;
      const js = read(file);
      assert.equal(js.total_thinking, 1);
      assert.equal(js.byte_offset, 60 * 1024);
      assert.deepEqual(read(file, { mode: 'invalid' }), js);
      assert.equal(status().backend, 'js');
      assert.equal(loads, 0);

      process.env.BRAID_CORE_BACKEND = 'auto';
      for (const [nodePath, reason] of [
        [process.env.BRAID_RUST_NODE_PATH + '.missing.node', 'missing'],
        [undefined, 'load_failed'],
      ]) {
        assert.deepEqual(read(file, { nodePath }), js);
        assert.equal(status().backend, 'js');
        assert.equal(status().reason, reason);
        assert.throws(() => read(file, { mode: 'rust', nodePath }), {
          category: 'capability_unavailable', effect: 'not_applied',
        });
        assert.equal(status().backend, null);
        assert.equal(status().reason, reason);
      }
      assert.ok(loads > 0);
    `,
    { EVENTS_FILE: eventsFile, BRAID_RUST_NODE_PATH: nodePath }
  );
});

test('MCP stdout contains exactly one JSON-RPC reply after native fallback', (t) => {
  const { eventsFile, nodePath } = fixture(t);
  assertStdout(
    `
      import { readJobEventTimeline as read } from './src/job-events-stream.mjs';
      import { getNativeCoreStatus as status } from './src/native-core.mjs';
      import './src/mcp/braid-mcp.mjs';
      assert.equal(read(process.env.EVENTS_FILE).total_thinking, 1);
      assert.equal(status().reason, 'load_failed');
    `,
    {
      BRAID_HOME: path.dirname(eventsFile),
      BRAID_CONFIG_DIR: path.dirname(eventsFile),
      BRAID_NO_UPDATE_CHECK: '1',
      BRAID_CORE_BACKEND: 'auto',
      BRAID_RUST_NODE_PATH: nodePath,
      EVENTS_FILE: eventsFile,
    },
    {
      input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      expected: '{"jsonrpc":"2.0","id":1,"result":{}}\n',
    }
  );
});

const operations = ['readJobEventTimeline'];
const handshake = JSON.stringify({ version: 1, operations });
const unavailable = { category: 'capability_unavailable', effect: 'not_applied' };

test('both a compatible handshake and a callable timeline export are required', (t) => {
  let calls = 0;
  for (const [response, reason] of [
    ['{', 'invalid_handshake'],
    [[handshake], 'invalid_handshake'],
    [JSON.stringify({ version: 1, operations: 'readJobEventTimeline' }), 'invalid_handshake'],
    [JSON.stringify({ version: 99, operations }), 'version_mismatch'],
    [JSON.stringify({ version: 1, operations: [] }), 'missing_operation'],
    [handshake, 'missing_export'],
  ]) {
    const { eventsFile, nodePath } = fakeAddon(t, {
      getHandshakeJson: () => response,
      readJobEventTimelineJson: response === handshake ? undefined : () => calls++,
    });
    const js = read(eventsFile, { mode: 'js' });
    assert.deepEqual(read(eventsFile, { mode: 'auto', nodePath }), js);
    assert.equal(status().backend, 'js');
    assert.equal(status().reason, reason);
    assert.throws(() => read(eventsFile, { mode: 'rust', nodePath }), unavailable);
    assert.equal(status().reason, reason);
    assert.equal(status().backend, null);
  }
  assert.equal(calls, 0);
});

test('auto and rust dispatch the v1 query and return only the native timeline', (t) => {
  const requests = [];
  const { eventsFile, nodePath } = fakeAddon(t, {
    getHandshakeJson: () => handshake,
    readJobEventTimelineJson(text) {
      requests.push(JSON.parse(text));
      return JSON.stringify({ version: 1, ok: true, result, reasons: [], evidenceVersion: null });
    },
  });
  const js = read(eventsFile, { mode: 'js' });
  const result = { ...js, streaming_text: 'native' };
  for (const mode of ['auto', 'rust']) {
    const options = { mode, nodePath, byteOffset: 7, maxItems: 3 };
    assert.deepEqual(read(eventsFile, options), result);
    assert.equal(status().backend, 'rust');
    assert.equal(status().reason, null);
    assert.deepEqual(status().handshake, { version: 1, operations });
    status().handshake.operations.pop();
  }
  const request = {
    version: 1,
    kind: 'query',
    operation: 'readJobEventTimeline',
    payload: { eventsFile, maxItems: 3, byteOffset: 7 },
  };
  assert.deepEqual(requests, [request, request]);
  assert.deepEqual(read(eventsFile, { mode: 'js', nodePath }), js);
  assert.equal(status().backend, 'js');
});

test('auto never retries a rejected, thrown or malformed query through JS', (t) => {
  let reply;
  let calls = 0;
  const { eventsFile, nodePath } = fakeAddon(t, {
    getHandshakeJson: () => handshake,
    readJobEventTimelineJson() {
      calls++;
      if (!reply) throw new Error('private input');
      return reply;
    },
  });
  const query = (options) => read(eventsFile, { mode: 'auto', nodePath, ...options });
  for (const options of [{ byteOffset: 2 ** 53 }, { maxItems: 0 }, { byteOffset: -1 }]) {
    assert.throws(() => query(options), { category: 'invalid_input', effect: 'not_applied' });
  }
  assert.equal(calls, 0);
  for (const category of ['invalid_input', 'unauthorized', 'corrupt_state', 'not_found']) {
    const error = { category, effect: 'not_applied' };
    reply = JSON.stringify({ version: 1, ok: false, error });
    assert.throws(query, error);
    assert.equal(status().backend, 'rust');
  }
  reply = JSON.stringify({ version: 99, ok: true, result: {} });
  assert.throws(query, unavailable);
  for (reply of [null, '{', '{"version":1,"ok":true,"result":null}']) {
    assert.throws(query, { message: 'execution_failed', effect: 'not_applied' });
    assert.equal(status().backend, 'rust');
  }
  reply = JSON.stringify({
    version: 1,
    ok: true,
    result: { items: [], byte_offset: 0, streaming_text: '界'.repeat(1_400_000) },
    reasons: [],
    evidenceVersion: null,
  });
  assert.throws(query, { category: 'execution_failed', effect: 'not_applied' });
  assert.equal(calls, 9);
});

test(
  'release N-API probe round-trips a safe offset through braid-core without writing to stdout',
  { skip: !fs.existsSync(addonPath) && !requireAddon ? 'release .node not built' : false },
  (t) => {
    assert.ok(fs.existsSync(addonPath), `Build and copy the release addon to ${addonPath}`);
    const { eventsFile } = fixture(t);
    assertStdout(
      `
      import { createRequire } from 'node:module';
      import { readJobEventTimeline as read } from './src/job-events-stream.mjs';
      import { getNativeCoreStatus as status } from './src/native-core.mjs';
      const file = process.env.EVENTS_FILE;
      const js = read(file);
      assert.deepEqual(read(file, { mode: 'auto' }), js);
      const addon = createRequire(import.meta.url)('./rust/target/release/braid_node.node');
      const handshake = JSON.parse(addon.getHandshakeJson());
      assert.equal(handshake.version, 1);
      assert.ok(Array.isArray(handshake.operations));
      assert.ok(!handshake.operations.includes('echoQueryProbe'));
      assert.deepEqual(status().handshake, handshake);
      process.env.BRAID_CORE_BACKEND = 'rust';
      if (handshake.operations.includes('readJobEventTimeline')) {
        assert.equal(status().backend, 'rust');
        assert.deepEqual(read(file), js);
        assert.equal(status().backend, 'rust');
      } else {
        assert.equal(status().backend, 'js');
        assert.equal(status().reason, 'missing_operation');
        assert.throws(() => read(file), {
          category: 'capability_unavailable', effect: 'not_applied',
        });
      }
      const payload = { byteOffset: Number.MAX_SAFE_INTEGER };
      const query = { version: 1, kind: 'query', operation: 'echoQueryProbe', payload };
      const probe = (text) => JSON.parse(addon.echoQueryProbeJson(text));
      const failure = (category) => ({
        version: 1, ok: false, error: { category, effect: 'not_applied' },
      });
      assert.deepEqual(probe(JSON.stringify(query)), {
        version: 1, ok: true, result: payload, reasons: [], evidenceVersion: null,
      });
      for (const change of [{ version: 99 }, { operation: 'unknown' }]) {
        assert.deepEqual(probe(JSON.stringify({ ...query, ...change })),
          failure('capability_unavailable'));
      }
      for (const change of [{ kind: 'action' }, { payload: { byteOffset: 2 ** 53 } }]) {
        assert.deepEqual(probe(JSON.stringify({ ...query, ...change })), failure('invalid_input'));
      }
      assert.deepEqual(probe('{'), failure('invalid_input'));
    `,
      { EVENTS_FILE: eventsFile }
    );
  }
);

test(
  'release delta transport matches JS across unchanged, patch, tool close, rotate and truncate',
  { skip: !fs.existsSync(addonPath) && !requireAddon ? 'release .node not built' : false },
  (t) => {
    assert.ok(fs.existsSync(addonPath), `Build and copy the release addon to ${addonPath}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-delta-'));
    t.after(() => {
      resetNativeCoreForTest();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const fileJs = path.join(dir, 'js.jsonl');
    const fileRust = path.join(dir, 'rust.jsonl');
    const appendBoth = (lines) => {
      const payload = lines.map((line) => JSON.stringify(line) + '\n').join('');
      fs.appendFileSync(fileJs, payload);
      fs.appendFileSync(fileRust, payload);
    };
    const assertMatch = (maxItems = 3) => {
      const jsOut = read(fileJs, { mode: 'js', maxItems });
      const rustOut = read(fileRust, { mode: 'rust', maxItems });
      assert.equal(status().backend, 'rust');
      assert.deepEqual(rustOut, jsOut);
    };

    appendBoth([
      { type: 'thinking', text: 't1', ts: 10 },
      { type: 'tool_call', id: 'c1', tool: 'read', input: 'a.js', ts: 20 },
      { type: 'text', text: 'he', ts: 30 },
    ]);
    assertMatch(3);
    assertMatch(3); // unchanged hit
    appendBoth([{ type: 'text', text: 'llo', delta: true, ts: 31 }]);
    assertMatch(3); // in-place text delta patch
    appendBoth([{ type: 'tool_result', id: 'c1', result: 'ok', ts: 40 }]);
    assertMatch(3); // in-place tool update patch
    appendBoth([
      { type: 'thinking', text: 't2', ts: 50 },
      { type: 'usage', input_tokens: 10, output_tokens: 5, ts: 60 },
    ]);
    assertMatch(3); // pop + telemetry update patch
    fs.writeFileSync(fileJs, '{"type":"thinking","text":"rewritten"}\n');
    fs.writeFileSync(fileRust, '{"type":"thinking","text":"rewritten"}\n');
    assertMatch(3); // shrink/rewrite resets to full
    fs.truncateSync(fileJs);
    fs.truncateSync(fileRust);
    assertMatch(3); // truncate to empty
  }
);
