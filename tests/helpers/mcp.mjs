import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mcpServerCommand } from './paths.mjs';

const CLIENT_INFO = { name: 'braid-test', version: '2.0.0' };
const PROTOCOL_VERSION = '2025-11-25';

function sessionEnv(env = process.env) {
  return { ...env, BRAID_NO_UPDATE_CHECK: '1' };
}

function parseLines(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// Keep the multi-request stdio helper for suites that exercise live server state.
export function openMcpSession(serverOrEnv, maybeEnv) {
  const env = typeof serverOrEnv === 'object' ? serverOrEnv : maybeEnv || process.env;
  const { command, args } = mcpServerCommand();
  const child = spawn(command, args, {
    env: sessionEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  return {
    rpc: (method, params) =>
      new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          reject(new Error(`MCP server exited early: ${stderr}`));
          return;
        }
        const id = nextId++;
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      }),
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    },
  };
}

export function rpcSync(method, params, options = {}) {
  const { env = process.env, capabilities = {}, clientInfo = CLIENT_INFO } = options;
  const { command, args } = mcpServerCommand();
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo, protocolVersion: PROTOCOL_VERSION, capabilities },
  };
  const request = { jsonrpc: '2.0', id: 2, method, params };
  const result = spawnSync(command, args, {
    input: `${JSON.stringify(initialize)}\n${JSON.stringify(request)}\n`,
    encoding: 'utf8',
    env: sessionEnv(env),
    cwd: options.cwd || process.cwd(),
    windowsHide: true,
    timeout: options.timeout ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const messages = parseLines(result.stdout);
  const reply = messages.find((message) => message.id === 2);
  if (!reply) {
    throw new Error(
      `MCP ${method} returned no reply (status=${result.status}): ${String(result.stderr || '')}`
    );
  }
  if (reply.error) {
    throw Object.assign(new Error(reply.error.message || 'MCP error'), {
      code: reply.error.code,
      data: reply.error.data,
    });
  }
  return reply.result;
}

const APP_CAPABILITIES = { extensions: { 'io.modelcontextprotocol/ui': {} } };

export async function callTool(braidBin, name, args = {}, options = {}) {
  const result = rpcSync(
    'tools/call',
    { name, arguments: args },
    {
      env: options.env || process.env,
    }
  );
  return result;
}

export function appTools() {
  const result = rpcSync('tools/list', {}, { capabilities: APP_CAPABILITIES });
  return result.tools;
}

export function readAppResource(uri) {
  const normalized = String(uri || '').split('?')[0];
  if (!/^ui:\/\/braid\/(global|thread)$/u.test(normalized)) {
    throw Object.assign(new Error('Unknown Braid resource'), { code: -32002 });
  }
  return rpcSync('resources/read', { uri }, { capabilities: APP_CAPABILITIES });
}

function validSession(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 256 && !trimmed.includes('\0') ? trimmed : '';
}

export function appCaller(params, host) {
  const meta = params?._meta;
  const session =
    validSession(meta?.threadId) ||
    validSession(meta?.['openai/session']) ||
    validSession(process.env.BRAID_CALLER_SESSION_ID);
  if (!session) return { BRAID_CALLER_HOST: process.env.BRAID_CALLER_HOST || host || 'codex' };
  return { BRAID_CALLER_HOST: 'codex', BRAID_CALLER_SESSION_ID: session };
}

export async function checkCodexViews(rpc) {
  const init = await rpc('initialize', {
    clientInfo: { name: 'codex-mcp-client' },
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
  });
  assert.deepEqual(init.result.capabilities.resources, {});
  const { tools } = (await rpc('tools/list', {})).result;
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) <= 7800);
  const resources = (await rpc('resources/list', {})).result.resources;
  assert.equal(resources.length, 2);
  for (const type of ['global', 'thread']) {
    const tool = tools.find((t) => t._meta?.['openai/ui']?.entrypoints[0].type === type);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const uri = tool._meta.ui.resourceUri;
    assert.match(uri, new RegExp(`^ui://braid/${type}\\?v=[0-9a-f]{8}$`));
    assert.ok(resources.some((r) => r.uri === uri));
    const [page] = (await rpc('resources/read', { uri })).result.contents;
    const [barePage] = (await rpc('resources/read', { uri: `ui://braid/${type}` })).result.contents;
    assert.equal(barePage.text, page.text);
    assert.equal(page.mimeType, 'text/html;profile=mcp-app');
    assert.match(page.text, /ui\/initialize/);
    assert.match(page.text, /BraidBoard\.mountWorkbench/);
    assert.match(page.text, /BraidBoard\.mount\(/);
    assert.match(page.text, /deleteJobs: \(payload\) => run\('delete', payload\)/);
    assert.ok(page.text.includes('委派任务'));
    assert.equal(page.text.includes('Braid Flow'), false);
    const opened = await rpc('tools/call', { name: tool.name, arguments: {} });
    assert.equal(opened.result.structuredContent.surface, type);
  }
  assert.equal((await rpc('resources/read', { uri: 'ui://braid/unknown' })).error.code, -32002);
}
