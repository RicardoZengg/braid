#!/usr/bin/env node
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveControlWorkspace } from '../control-actions.mjs';
import { sendJson, serveGetRoute, servePostRoute } from './routes.mjs';
import { evaluateSidecarRequest } from './security.mjs';
import { createSidecarSseHub } from './sse.mjs';

const BIND_HOST = '127.0.0.1';
const WHATWG_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

export function isWhatwgBadPort(port) {
  const n = Number(port);
  return !Number.isInteger(n) || n < 1024 || WHATWG_BAD_PORTS.has(n);
}

function listenOn(srv, portNum) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(portNum, BIND_HOST, () => resolve(srv.address()?.port || portNum));
  });
}

async function bindServerAvoidingBadPorts(server, listenPort) {
  if (listenPort !== 0) {
    await listenOn(server, listenPort);
    return;
  }
  const held = [];
  try {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const probe = net.createServer();
      const portNum = await listenOn(probe, 0);
      if (!isWhatwgBadPort(portNum)) {
        await new Promise((done) => probe.close(() => done()));
        await listenOn(server, portNum);
        return;
      }
      held.push(probe);
    }
    await listenOn(server, 0);
  } finally {
    for (const s of held) {
      try {
        s.close();
      } catch {}
    }
  }
}

export function startSidecarServer({
  port,
  token,
  workspaceFallback,
  quiet = false,
  strictReadAuth = false,
  allowedHosts,
} = {}) {
  const listenPort =
    port !== undefined ? Number(port) : Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken =
    token !== undefined
      ? String(token || '')
      : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const enforceReadAuth = Boolean(strictReadAuth) || process.env.BRAID_UI_STRICT_READ_AUTH === '1';
  // Keep active SSE streams well below Chromium's 6-connection HTTP/1.1 per-origin limit
  // so long-lived streams can never starve API fetches behind a local reverse proxy.
  const sseHub = createSidecarSseHub({ maxClients: 2, evictOldest: true });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${BIND_HOST}`);
      const guard = evaluateSidecarRequest(req, url, {
        expectedToken,
        strictReadAuth: enforceReadAuth,
        allowedHosts,
      });
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const wsParam = url.searchParams.get('workspace') || '';
        const trajParam = String(url.searchParams.get('trajectoryId') || '').trim();
        const resolved = resolveControlWorkspace({
          workspace: wsParam,
          trajectoryId: trajParam,
          fallback: workspaceFallback,
        });
        if (!resolved.ok) {
          sendJson(res, 404, { ok: false, error: resolved.error });
          return;
        }
        const clientId = String(url.searchParams.get('clientId') || '').trim() || null;
        sseHub.handleRequest(req, res, {
          workspace: resolved.workspace,
          trajectoryDir: resolved.trajectoryDir,
          clientId,
        });
        return;
      }
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        (await serveGetRoute(req, res, url, workspaceFallback, sseHub))
      ) {
        return;
      }
      if (await servePostRoute(req, res, url, workspaceFallback, sseHub)) {
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal server error' });
    }
  });

  return bindServerAvoidingBadPorts(server, listenPort).then(() => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
    if (!quiet) {
      process.stdout.write(`[sidecar] listening on ${BIND_HOST}:${actualPort}\n`);
    }
    return {
      server,
      host: BIND_HOST,
      port: actualPort,
      url: `http://${BIND_HOST}:${actualPort}`,
      close: () =>
        new Promise((done) => {
          sseHub.close();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
    };
  });
}

function parseCliPortArg(argv) {
  const idx = argv.indexOf('--port');
  if (idx >= 0 && argv[idx + 1] !== undefined) return Number(argv[idx + 1]);
  return undefined;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cliPort = parseCliPortArg(process.argv.slice(2));
  const started = await startSidecarServer({ port: cliPort });
  const shutdown = () => {
    void started.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
