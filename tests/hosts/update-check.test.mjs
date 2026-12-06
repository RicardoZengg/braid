import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  checkForUpdate,
  compareSemver,
  consumeCachedUpdateNotice,
  DEFAULT_UPDATE_URL,
  detectStaleConfigOverrides,
  PACKAGE_VERSION,
  readUpdateCache,
} from '../../src/update-check.mjs';
import { BRAID_BIN, FAKE_FILES, MCP_SERVER, ROOT_DIR } from '../helpers/paths.mjs';

const FAKE_AGY = FAKE_FILES.agy;
const NEWER_VERSION = '99.0.0';

function makeTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-upd-'));
  const home = path.join(base, 'braid-home');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
  return { base, home, repo };
}

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/package.json` });
    });
  });
}

function startPayloadServer(payload, capture = {}) {
  return startJsonServer((req, res) => {
    capture.headers = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
}

test('all plugin manifests share the exact PACKAGE_VERSION', () => {
  const manifestPaths = [
    'package.json',
    '.antigravity-plugin/plugin.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.grok-plugin/plugin.json',
    'dsh/package.json',
  ];
  for (const rel of manifestPaths) {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'));
    assert.equal(data.version, PACKAGE_VERSION, `${rel} version must match package.json`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@ricardozengg/braid');
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(pkg.dependencies, undefined);
});

test('DEFAULT_UPDATE_URL targets the official GitHub Releases API', () => {
  assert.equal(
    DEFAULT_UPDATE_URL,
    'https://api.github.com/repos/RicardoZengg/braid/releases/latest'
  );
});

test('checkForUpdate parses GitHub Release tags and package.json version fallback', async () => {
  const { base, home } = makeTempEnv();
  const cachePath = (name) => path.join(home, name);
  try {
    const release = {};
    const gh = await startPayloadServer({ tag_name: 'v9.9.9', draft: false }, release);
    try {
      const result = await checkForUpdate({ url: gh.url, cachePath: cachePath('gh.json') });
      assert.equal(result.ok, true);
      assert.equal(result.latest_version, '9.9.9');
      assert.equal(result.update_available, true);
      assert.equal(release.headers.accept, 'application/vnd.github+json, application/json');
      assert.equal(release.headers['user-agent'], `braid/${PACKAGE_VERSION}`);
    } finally {
      gh.server.close();
    }

    const npm = await startPayloadServer({ name: 'braid', version: '9.9.8' });
    try {
      const result = await checkForUpdate({ url: npm.url, cachePath: cachePath('npm.json') });
      assert.equal(result.ok, true);
      assert.equal(result.latest_version, '9.9.8');
    } finally {
      npm.server.close();
    }

    const draft = await startPayloadServer({ tag_name: 'v9.9.9', draft: true });
    try {
      const result = await checkForUpdate({ url: draft.url, cachePath: cachePath('draft.json') });
      assert.equal(result.ok, false);
      assert.match(result.error, /missing valid version/);
    } finally {
      draft.server.close();
    }

    const draftFallback = await startPayloadServer({ draft: true, version: '9.9.7' });
    try {
      const result = await checkForUpdate({
        url: draftFallback.url,
        cachePath: cachePath('draft-fallback.json'),
      });
      assert.equal(result.ok, true);
      assert.equal(result.latest_version, '9.9.7');
    } finally {
      draftFallback.server.close();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('compareSemver orders stable and pre-release versions accurately', () => {
  assert.equal(compareSemver('0.2.0', '0.1.0'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1);
  assert.equal(compareSemver('0.2.0', '0.2.0-rc.1'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.1.0'), 1);
});

test('checkForUpdate uses HTTP server, respects TTL cache, and handles opt-out', async () => {
  const { base, home } = makeTempEnv();
  let hits = 0;
  const { server, url } = await startJsonServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'braid', version: NEWER_VERSION }));
  });
  const cachePath = path.join(home, 'update-check.json');
  try {
    const first = await checkForUpdate({ url, cachePath, ttlMs: 60_000 });
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.latest_version, NEWER_VERSION);
    assert.equal(first.update_available, true);
    assert.equal(hits, 1);

    const second = await checkForUpdate({ url, cachePath, ttlMs: 60_000 });
    assert.equal(second.ok, true);
    assert.equal(second.cached, true);
    assert.equal(second.update_available, true);
    assert.equal(hits, 1);

    const disabled = await checkForUpdate({ url, cachePath, config: { updateCheck: false } });
    assert.equal(disabled.skipped, true);
    assert.equal(disabled.reason, 'disabled');

    const notice1 = consumeCachedUpdateNotice({ cachePath, cooldownMs: 60_000 });
    assert.ok(notice1.includes(`update available: ${PACKAGE_VERSION} -> ${NEWER_VERSION}`));
    const notice2 = consumeCachedUpdateNotice({ cachePath, cooldownMs: 60_000 });
    assert.equal(notice2, null);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('BUG-20 offline outranks a cached failure and failures back off', async () => {
  const { base, home } = makeTempEnv();
  const cachePath = path.join(home, 'update-check.json');
  const staleError = {
    checkedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    latestVersion: null,
    error: 'timed out after 800ms',
  };
  fs.writeFileSync(cachePath, JSON.stringify(staleError));
  try {
    const offline = await checkForUpdate({
      cachePath,
      offline: true,
      url: 'https://example.invalid/latest',
    });
    assert.equal(offline.skipped, true);
    assert.equal(offline.reason, 'offline');
    assert.ok(!offline.error, 'offline must not surface the previous network error');

    let hits = 0;
    const failing = async () => {
      hits += 1;
      throw new Error('network down');
    };
    const first = await checkForUpdate({
      cachePath,
      url: 'https://example.invalid/latest',
      fetchImpl: failing,
    });
    assert.equal(hits, 1);
    assert.equal(first.ok, false);
    assert.match(first.error, /network down/u);

    // A fresh failure keeps the short backoff: no second network attempt.
    const second = await checkForUpdate({
      cachePath,
      url: 'https://example.invalid/latest',
      fetchImpl: failing,
    });
    assert.equal(hits, 1);
    assert.equal(second.cached, true);
    assert.match(second.error, /network down/u);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function runBraidAsync(args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRAID_BIN, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('doctor, send, and MCP surface update notices and stale legacy config overrides', async () => {
  const { base, home, repo } = makeTempEnv();
  const { server, url } = await startJsonServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'braid', version: NEWER_VERSION }));
  });

  try {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        mappings: { codex: { astra: 'gpt-6-astra', sol: 'gpt-6.1-sol' } },
      })
    );

    const stale = detectStaleConfigOverrides({
      'mappings.codex.astra': { value: 'gpt-6-astra', scope: 'global', source: 'x' },
    });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].builtin_value, 'gpt-6.2-astra');

    const env = {
      ...process.env,
      BRAID_HOME: home,
      BRAID_UPDATE_URL: url,
      AGY_BIN: FAKE_AGY,
    };

    const docRes = await runBraidAsync(['doctor', '--json'], { cwd: repo, env });
    assert.equal(docRes.status, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.update.update_available, true);
    assert.equal(docJson.update.latest_version, NEWER_VERSION);
    assert.equal(docJson.stale_overrides.length, 2);

    const cfgText = await runBraidAsync(['config'], { cwd: repo, env });
    assert.equal(cfgText.status, 0);
    assert.match(cfgText.stdout, /braid config --init --global --force/);

    const send1 = await runBraidAsync(
      ['send', '--to', 'agy', '--readonly', '--prompt', 'hello', '--json'],
      { cwd: repo, env }
    );
    assert.equal(send1.status, 0, send1.stderr);
    const send1Id = JSON.parse(send1.stdout).job_id;
    assert.ok(send1Id);
    assert.ok(
      send1.stderr.includes(`[braid] update available: ${PACKAGE_VERSION} -> ${NEWER_VERSION}`)
    );

    const send2 = await runBraidAsync(
      ['send', '--to', 'agy', '--readonly', '--prompt', 'hello again', '--json'],
      { cwd: repo, env }
    );
    assert.equal(send2.status, 0, send2.stderr);
    const send2Id = JSON.parse(send2.stdout).job_id;
    assert.doesNotMatch(send2.stderr, /update available/);

    const cache = readUpdateCache(path.join(home, 'update-check.json'));
    fs.writeFileSync(
      path.join(home, 'update-check.json'),
      JSON.stringify({ ...cache, lastNotifiedAt: null, lastNotifiedVersion: null })
    );

    const mcp = spawn(process.execPath, [MCP_SERVER], { cwd: repo, env });
    const mcpClosed = new Promise((resolve) => mcp.once('close', resolve));
    const pending = new Map();
    let buf = '';
    mcp.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });
    let nextId = 1;
    const rpc = (method, params) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let mcpJobId = null;
    try {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      const call = await rpc('tools/call', {
        name: 'braid_send',
        arguments: { cwd: repo, to: 'agy', readonly: true, prompt: 'MCP update smoke' },
      });
      assert.equal(call.result.isError, false);
      mcpJobId = JSON.parse(call.result.content[0].text).job_id;
      assert.ok(mcpJobId);
      assert.ok(
        (call.result.content[1]?.text || '').includes(
          `update available: ${PACKAGE_VERSION} -> ${NEWER_VERSION}`
        )
      );
    } finally {
      if (mcp.exitCode === null && mcp.signalCode === null) {
        mcp.kill('SIGTERM');
      }
      await Promise.race([mcpClosed, new Promise((r) => setTimeout(r, 3000))]);
    }

    for (const id of [send1Id, send2Id, mcpJobId].filter(Boolean)) {
      await runBraidAsync(['wait', id, '--timeout', '10s'], { cwd: repo, env });
    }

    const reset = await runBraidAsync(['config', '--init', '--global', '--force'], {
      cwd: repo,
      env,
    });
    assert.equal(reset.status, 0);
    const afterDoc = await runBraidAsync(['doctor', '--offline', '--json'], { cwd: repo, env });
    assert.equal(afterDoc.status, 0);
    assert.equal(JSON.parse(afterDoc.stdout).stale_overrides.length, 0);
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
