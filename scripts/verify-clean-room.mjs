#!/usr/bin/env node
// Clean-room verification for the native braid binary and the npm thin package.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_NAME = process.platform === 'win32' ? 'braid.exe' : 'braid';
const PACK_REQUIRED = [
  'bin/braid.mjs',
  'src/cli.mjs',
  'src/flow/index.mjs',
  'dsh/index.mjs',
  '.antigravity-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.grok-plugin/plugin.json',
];
const ISOLATED_KEYS = [
  'AGY_BIN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'BRAID_BIN_NATIVE',
  'BRAID_CONFIG',
  'BRAID_CONFIG_DIR',
  'BRAID_CORE_BACKEND',
  'BRAID_HOME',
  'BRAID_MCP_STATUS_VIEW',
  'BRAID_NATIVE_WORKER',
  'BRAID_RUST_NODE_PATH',
  'BRAID_SIDECAR_HOST',
  'BRAID_UI_ALLOWED_HOSTS',
  'BRAID_UI_DIR',
  'BRAID_UI_STRICT_READ_AUTH',
  'BRAID_UPDATE_URL',
  'CLAUDE_BIN',
  'CLAUDE_CONFIG_DIR',
  'CODEX_BIN',
  'CODEX_HOME',
  'CODEX_THREAD_ID',
  'DSH_BIN',
  'DSH_HOME',
  'DSH_SESSION_ID',
  'GROK_BIN',
  'GROK_HOME',
  'NODE_OPTIONS',
  'NODE_PATH',
];

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveBinary(explicit) {
  let candidates;
  if (explicit) {
    candidates = [path.resolve(explicit)];
  } else {
    const fromEnv = (process.env.BRAID_BIN_NATIVE || '').trim();
    if (fromEnv) {
      candidates = [path.resolve(fromEnv)];
    } else {
      const platformKey = `${process.platform}-${process.arch}`;
      candidates = [
        path.join(ROOT, 'native', platformKey, BIN_NAME),
        path.join(ROOT, 'rust', 'target', 'release', BIN_NAME),
        path.join(ROOT, 'rust', 'target', 'debug', BIN_NAME),
      ];
    }
  }
  const found = candidates.find(isFile);
  if (!found) throw new Error(`native braid binary not found (tried ${candidates.join(', ')})`);
  return found;
}

function cleanEnv(root, homeDir, tmpDir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('BRAID_CALLER_')) delete env[key];
  }
  for (const key of ISOLATED_KEYS) delete env[key];
  env.HOME = root;
  env.USERPROFILE = root;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.TMPDIR = tmpDir;
  env.BRAID_HOME = homeDir;
  env.BRAID_CONFIG_DIR = homeDir;
  env.BRAID_NO_UPDATE_CHECK = '1';
  env.BRAID_UI_DIR = path.join(root, 'missing-ui');
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.CODEX_HOME = path.join(root, 'hosts/codex');
  env.DSH_HOME = path.join(root, 'hosts/dsh');
  env.GROK_HOME = path.join(root, 'hosts/grok');
  env.CLAUDE_CONFIG_DIR = path.join(root, 'hosts/claude');
  const missing = path.join(root, 'missing-driver');
  for (const key of ['AGY_BIN', 'CODEX_BIN', 'CLAUDE_BIN', 'DSH_BIN', 'GROK_BIN']) {
    env[key] = missing;
  }
  return env;
}

function runBinary(binPath, args, { cwd, env, input = '' }) {
  const result = spawnSync(binPath, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `braid ${args.join(' ')} failed (${result.status}): ${result.stderr}`
  );
  return result;
}

function verifyMcp(binPath, repoDir, env) {
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'braid-clean-room' } },
    },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'braid_status', arguments: { cwd: repoDir } },
    },
  ];
  const input = `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`;
  const result = runBinary(binPath, ['mcp'], { cwd: repoDir, env, input });
  const lines = result.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  assert.equal(
    lines.length,
    requests.length,
    'braid mcp stdout must contain only JSON-RPC replies'
  );
  const replies = new Map();
  for (const line of lines) {
    const reply = JSON.parse(line);
    assert.equal(reply.jsonrpc, '2.0', `invalid MCP reply: ${line.slice(0, 120)}`);
    replies.set(reply.id, reply);
  }
  assert.equal(replies.get(1)?.result?.serverInfo?.name, 'braid');
  const tools = replies.get(2)?.result?.tools;
  assert.ok(Array.isArray(tools), 'tools/list missing tools array');
  assert.ok(
    tools.some((tool) => tool.name === 'braid_status'),
    'tools/list missing braid_status'
  );
  const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  assert.ok(bytes <= 7800, `tools/list payload ${bytes} bytes exceeds 7800`);
  const call = replies.get(3)?.result;
  assert.ok(call && call.isError !== true, `braid_status failed: ${JSON.stringify(call)}`);
  assert.ok(call.content?.[0]?.text, 'braid_status returned empty content');
  console.log(`clean-room: mcp ok (${tools.length} tools, ${bytes} bytes)`);
}

function httpRequest(port, { method = 'GET', route = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: route, method, headers, timeout: 15000 },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error(`HTTP ${method} ${route} timed out`)));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function waitForSidecar(child, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    let settled = false;
    let timer;
    const finish = (handler, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      handler(value);
    };
    timer = setTimeout(() => {
      finish(reject, new Error(`sidecar startup timed out\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const match = /^\[sidecar\] listening on 127\.0\.0\.1:(\d+)\s*$/mu.exec(buffer);
      if (match) finish(resolve, Number(match[1]));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish(reject, error));
    child.on('exit', (code, signal) => {
      finish(reject, new Error(`sidecar exited early (${code ?? signal})\n${stderr}`));
    });
  });
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  if (await Promise.race([exited.then(() => true), delay(5000).then(() => false)])) return;
  child.kill('SIGKILL');
  await Promise.race([exited.then(() => true), delay(2000).then(() => false)]);
}

async function verifySidecar(binPath, repoDir, env) {
  const token = randomBytes(24).toString('hex');
  const child = spawn(binPath, ['sidecar', '--port', '0'], {
    cwd: repoDir,
    env: { ...env, ANTIGRAVITY_SIDECAR_UI_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    const port = await waitForSidecar(child);
    const index = await httpRequest(port, { route: '/' });
    assert.equal(index.status, 200, `GET / status ${index.status}: ${index.body.slice(0, 200)}`);
    assert.match(String(index.headers['content-type']), /^text\/html/u);
    assert.match(index.body, /<title>Braid<\/title>/u);
    assert.match(index.body, /id="braid-root"/u);
    assert.match(index.body, /\/board\.js/u);
    const board = await httpRequest(port, { route: '/board.js' });
    assert.equal(board.status, 200, `GET /board.js status ${board.status}`);
    assert.ok(board.body.includes('BraidBoard'), 'embedded board.js asset missing');
    const ctl = await httpRequest(port, {
      method: 'POST',
      route: '/api/ctl',
      headers: { 'content-type': 'application/json', 'x-sidecar-token': token },
      body: JSON.stringify({ action: 'list' }),
    });
    assert.equal(ctl.status, 200, `POST /api/ctl status ${ctl.status}: ${ctl.body.slice(0, 200)}`);
    const payload = JSON.parse(ctl.body);
    assert.notEqual(payload.ok, false, `POST /api/ctl returned error: ${ctl.body}`);
    assert.ok(Array.isArray(payload.jobs), 'POST /api/ctl missing jobs array');
    console.log(`clean-room: sidecar ok on 127.0.0.1:${port}`);
  } finally {
    await terminateChild(child);
  }
}

async function removeDir(dir) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
      await delay(200);
    }
  }
}

async function verifyStandaloneBinary(binary) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-clean-room-'));
  try {
    const binDir = path.join(root, 'bin');
    const repoDir = path.join(root, 'repo');
    const homeDir = path.join(root, 'home');
    const tmpDir = path.join(root, 'tmp');
    for (const dir of [binDir, repoDir, homeDir, tmpDir]) fs.mkdirSync(dir, { recursive: true });
    const cleanBin = path.join(binDir, BIN_NAME);
    fs.copyFileSync(binary, cleanBin);
    if (process.platform !== 'win32') fs.chmodSync(cleanBin, 0o755);
    for (const leaked of ['rust', 'src', 'node_modules', 'package.json']) {
      assert.equal(fs.existsSync(path.join(root, leaked)), false, `clean room leaked ${leaked}`);
    }
    const env = cleanEnv(root, homeDir, tmpDir);
    const git = spawnSync('git', ['init', '-q'], {
      cwd: repoDir,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(git.status, 0, `git init failed: ${git.stderr}`);
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

    const versionRun = runBinary(cleanBin, ['--version'], { cwd: repoDir, env });
    assert.equal(versionRun.stdout.trim(), `braid ${version}`);
    console.log(`clean-room: --version ok (${version})`);

    const statusRun = runBinary(cleanBin, ['status', '--json'], { cwd: repoDir, env });
    const statusText = statusRun.stdout.trim();
    assert.ok(statusText.length > 0, 'status --json returned no output');
    if (statusText.startsWith('{')) JSON.parse(statusText);
    console.log('clean-room: status ok');

    const doctorRun = runBinary(cleanBin, ['doctor', '--json'], { cwd: repoDir, env });
    const doctor = JSON.parse(doctorRun.stdout);
    assert.ok(doctor !== null && typeof doctor === 'object' && !Array.isArray(doctor));
    console.log('clean-room: doctor ok');

    verifyMcp(cleanBin, repoDir, env);
    await verifySidecar(cleanBin, repoDir, env);
  } finally {
    await removeDir(root);
  }
}

function verifyNpmPack() {
  const npmArgs = ['pack', '--dry-run', '--json'];
  const isWin = process.platform === 'win32';
  const command = isWin ? process.env.ComSpec || 'cmd.exe' : 'npm';
  const args = isWin ? ['/d', '/s', '/c', 'npm.cmd', ...npmArgs] : npmArgs;
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `npm pack --dry-run failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const files = (entry?.files || []).map((file) => file.path);
  assert.ok(files.length > 0, 'npm pack produced an empty file list');
  const leaked = files.filter(
    (file) =>
      file.startsWith('rust/') ||
      file.startsWith('tests/') ||
      file.startsWith('node_modules/') ||
      file.endsWith('.node')
  );
  assert.deepEqual(leaked, [], `npm pack leaked: ${leaked.join(', ')}`);
  for (const required of PACK_REQUIRED) {
    assert.ok(files.includes(required), `npm package missing ${required}`);
  }
  console.log(`clean-room: npm pack tarball ok (${files.length} files)`);
}

function parseArgs(argv) {
  const options = { bin: null, skipPack: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--skip-pack') {
      options.skipPack = true;
    } else if (arg === '--bin') {
      const value = argv[index + 1];
      if (!value) throw new Error('--bin requires a path');
      options.bin = value;
      index += 1;
    } else if (arg.startsWith('--bin=')) {
      options.bin = arg.slice('--bin='.length);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const binary = resolveBinary(options.bin);
  console.log(`clean-room: standalone binary ${binary}`);
  await verifyStandaloneBinary(binary);
  if (!options.skipPack) verifyNpmPack();
  console.log('clean-room: all checks passed');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`verify-clean-room: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
