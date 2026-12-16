import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const SIDECAR_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(SIDECAR_DIR, '..', 'ui');

const STATIC_FILES = {
  '/board.css': {
    file: path.join(UI_DIR, 'braid-board.css'),
    type: 'text/css; charset=utf-8',
  },
  '/board.js': {
    file: path.join(UI_DIR, 'braid-board.js'),
    type: 'application/javascript; charset=utf-8',
  },
  '/sidecar-bridge.js': {
    file: path.join(SIDECAR_DIR, 'sidecar-bridge.js'),
    type: 'application/javascript; charset=utf-8',
  },
};

const INDEX_HTML =
  '<!DOCTYPE html>\n' +
  '<html lang="en">\n' +
  '<head>\n' +
  '  <meta charset="utf-8" />\n' +
  '  <meta name="viewport" content="width=device-width, initial-scale=1" />\n' +
  '  <title>Braid</title>\n' +
  '  <link rel="stylesheet" href="/board.css" />\n' +
  '</head>\n' +
  '<body>\n' +
  '  <div id="braid-root" style="height:100vh;width:100vw;overflow:hidden"></div>\n' +
  '  <script src="/board.js"></script>\n' +
  '  <script src="/sidecar-bridge.js"></script>\n' +
  '</body>\n' +
  '</html>\n';

const fileCache = new Map();

function buildEntry(raw) {
  return {
    raw,
    gzip: gzipSync(raw),
    etag: `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`,
  };
}

const INDEX_ENTRY = buildEntry(Buffer.from(INDEX_HTML, 'utf8'));

/**
 * Raw + gzip buffers and the ETag for one file, re-read only when `(mtimeMs, size)` moved: a dev
 * edit shows up on the next request without restarting the sidecar.
 */
export function readStaticAsset(file) {
  const stat = fs.statSync(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit;
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, ...buildEntry(fs.readFileSync(file)) };
  fileCache.set(file, entry);
  return entry;
}

function matchesIfNoneMatch(header, etag) {
  const bare = etag.replace(/"/gu, '');
  return String(header ?? '')
    .split(',')
    .some((part) => {
      const token = part.trim().replace(/^W\//u, '').replace(/"/gu, '');
      return token === '*' || token === bare;
    });
}

function acceptsGzip(header) {
  for (const part of String(header ?? '')
    .toLowerCase()
    .split(',')) {
    const [name, ...params] = part.split(';').map((value) => value.trim());
    if (name !== 'gzip') continue;
    const q = params.find((param) => param.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

function sendAsset(req, res, asset) {
  const headers = { ETag: asset.etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-cache' };
  if (matchesIfNoneMatch(req.headers['if-none-match'], asset.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const useGzip = acceptsGzip(req.headers['accept-encoding']);
  const body = useGzip ? asset.gzip : asset.raw;
  res.writeHead(200, {
    'Content-Type': asset.type,
    'Content-Length': body.length,
    ...headers,
    ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Serve `/`, `/sidebar`, `/board.css`, `/board.js`, `/sidecar-bridge.js`; false = not static. */
export function serveStaticAsset(req, res, url) {
  if (url.pathname === '/' || url.pathname === '/sidebar') {
    sendAsset(req, res, { type: 'text/html; charset=utf-8', ...INDEX_ENTRY });
    return true;
  }
  const asset = STATIC_FILES[url.pathname];
  if (!asset) return false;
  sendAsset(req, res, { type: asset.type, ...readStaticAsset(asset.file) });
  return true;
}
