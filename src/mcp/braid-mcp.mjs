#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for `braid`.
 *
 * Supports both MCP standard newline-delimited JSON-RPC 2.0 and LSP-style
 * `Content-Length` framed JSON-RPC 2.0 automatically.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { callTool, TOOLS } from './tools.mjs';
import {
  appCaller,
  appTools,
  callAppTool,
  readAppResource,
  resources,
  supportsApps,
} from './codex-app.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveBraidBin() {
  if (process.env.BRAID_BIN) return process.env.BRAID_BIN;
  try {
    const runtimeJson = JSON.parse(
      fs.readFileSync(path.join(SELF_DIR, 'braid-runtime.json'), 'utf8')
    );
    if (runtimeJson?.braidBin && fs.existsSync(runtimeJson.braidBin)) return runtimeJson.braidBin;
  } catch {}
  return path.resolve(SELF_DIR, '..', '..', 'bin', 'braid.mjs');
}

function resolvePackageVersion() {
  try {
    const pkgPath = path.resolve(SELF_DIR, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '1.4.4';
}

const BRAID_BIN = resolveBraidBin();
const BRAID_VERSION = resolvePackageVersion();

let framingMode = 'jsonl';
let clientCallerHost = null;
let appsEnabled = false;

function triggerUpdateCheckOnce() {
  const disabled = ['1', 'true'].includes(
    String(process.env.BRAID_NO_UPDATE_CHECK || '').toLowerCase()
  );
  if (disabled) return;
  if (!process.env.BRAID_UPDATE_URL && (process.env.NODE_TEST_CONTEXT || process.env.CI)) return;
  try {
    const child = spawn(process.execPath, [BRAID_BIN, '_update_check'], {
      cwd: os.tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {}
}

function sendMessage(msg) {
  const payload = JSON.stringify(msg);
  if (framingMode === 'content-length') {
    const byteLen = Buffer.byteLength(payload, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
  } else {
    process.stdout.write(`${payload}\n`);
  }
}

const RPC_METHODS = {
  initialize(params) {
    appsEnabled = supportsApps(params);
    const clientName = params?.clientInfo?.name;
    if (typeof clientName === 'string' && clientName.trim()) {
      clientCallerHost = clientName.trim();
    }
    triggerUpdateCheckOnce();
    const negotiated = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(params?.protocolVersion)
      ? params.protocolVersion
      : '2024-11-05';
    return {
      protocolVersion: negotiated,
      capabilities: appsEnabled ? { tools: {}, resources: {} } : { tools: {} },
      serverInfo: { name: 'braid', version: BRAID_VERSION },
      instructions:
        'Delegate with braid_send/braid_wait (or braid_flow/braid_wait) and always pass your ' +
        'absolute workspace `cwd`.',
    };
  },
  ping() {
    return {};
  },
  'tools/list'() {
    return { tools: appsEnabled ? appTools : TOOLS };
  },
  'resources/list'() {
    return { resources: appsEnabled ? resources : [] };
  },
  'resources/read'(params) {
    return readAppResource(appsEnabled && params?.uri);
  },
  'tools/call'(params) {
    if (appsEnabled) {
      const env = appCaller(params, clientCallerHost);
      return callAppTool(BRAID_BIN, params, env);
    }
    const env =
      !process.env.BRAID_CALLER_HOST && clientCallerHost
        ? { BRAID_CALLER_HOST: clientCallerHost }
        : null;
    return callTool(BRAID_BIN, params?.name, params?.arguments || {}, { env });
  },
};

async function handleRpc(request) {
  if (!request || typeof request !== 'object') return;
  if (!Object.prototype.hasOwnProperty.call(request, 'id')) return;

  const { id, method, params } = request;
  const handler = Object.prototype.hasOwnProperty.call(RPC_METHODS, method)
    ? RPC_METHODS[method]
    : null;
  if (!handler) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
    return;
  }

  try {
    const result = await handler(params);
    sendMessage({ jsonrpc: '2.0', id, result });
  } catch (error) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: error.code || -32603, message: error.message || 'Internal error' },
    });
  }
}

let buffer = Buffer.alloc(0);

function consumeContentLengthFrame() {
  framingMode = 'content-length';
  const sepIdx = buffer.indexOf('\r\n\r\n');
  if (sepIdx === -1) return false;
  const headerStr = buffer.subarray(0, sepIdx).toString('utf8');
  const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
  if (!match) {
    buffer = buffer.subarray(sepIdx + 4);
    return true;
  }
  const len = Number(match[1]);
  const bodyStart = sepIdx + 4;
  if (buffer.length < bodyStart + len) return false;
  const bodyStr = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
  buffer = buffer.subarray(bodyStart + len);
  try {
    void handleRpc(JSON.parse(bodyStr));
  } catch {}
  return true;
}

function consumeJsonlFrame() {
  const nlIdx = buffer.indexOf(0x0a);
  if (nlIdx === -1) return false;
  const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
  buffer = buffer.subarray(nlIdx + 1);
  if (line) {
    try {
      void handleRpc(JSON.parse(line));
    } catch {}
  }
  return true;
}

function drainBuffer() {
  while (buffer.length > 0) {
    const headerCheck = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
    const progressed = /^Content-Length:/i.test(headerCheck)
      ? consumeContentLengthFrame()
      : consumeJsonlFrame();
    if (!progressed) return;
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainBuffer();
});
