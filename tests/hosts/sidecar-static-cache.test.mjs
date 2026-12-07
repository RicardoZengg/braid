import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { startSidecarServer } from '../../src/sidecar/server.mjs';
import { readStaticAsset } from '../../src/sidecar/static-cache.mjs';

// `fetch` negotiates and silently decompresses gzip, so raw bytes need the plain HTTP client.
function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
  });
}

async function withSidecar(fn) {
  const sidecar = await startSidecarServer({ port: 0, token: 'test-tok', quiet: true });
  try {
    await fn(sidecar);
  } finally {
    await sidecar.close();
  }
}

const ASSETS = [
  ['/board.js', 'application/javascript; charset=utf-8', /BraidBoard/u],
  ['/board.css', 'text/css; charset=utf-8', /[{}]/u],
  ['/sidecar-bridge.js', 'application/javascript; charset=utf-8', /window/u],
  ['/', 'text/html; charset=utf-8', /<title>Braid<\/title>/u],
];

test('static assets answer 200 with ETag, Vary and Cache-Control: no-cache', async () => {
  await withSidecar(async ({ url }) => {
    for (const [route, contentType, pattern] of ASSETS) {
      const res = await httpGet(`${url}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers['content-type'], contentType, route);
      assert.match(res.headers.etag, /^"[0-9a-f]{16}"$/u, route);
      assert.equal(res.headers.vary, 'Accept-Encoding', route);
      assert.equal(res.headers['cache-control'], 'no-cache', route);
      assert.equal(res.headers['content-encoding'], undefined, route);
      assert.equal(Number(res.headers['content-length']), res.body.length, route);
      assert.match(res.body.toString('utf8'), pattern, route);
    }
  });
});

test('Accept-Encoding: gzip serves a strictly smaller, byte-identical payload', async () => {
  await withSidecar(async ({ url }) => {
    for (const route of ['/board.js', '/board.css', '/sidecar-bridge.js', '/']) {
      const raw = await httpGet(`${url}${route}`);
      const gz = await httpGet(`${url}${route}`, { 'Accept-Encoding': 'gzip, deflate, br' });
      assert.equal(gz.status, 200, route);
      assert.equal(gz.headers['content-encoding'], 'gzip', route);
      assert.equal(gz.headers.vary, 'Accept-Encoding', route);
      assert.equal(Number(gz.headers['content-length']), gz.body.length, route);
      assert.ok(gz.body.length < raw.body.length, `${route} ${gz.body.length}/${raw.body.length}`);
      assert.deepEqual(gunzipSync(gz.body), raw.body, route);
      assert.equal(gz.headers.etag, raw.headers.etag, route);

      const refused = await httpGet(`${url}${route}`, { 'Accept-Encoding': 'gzip;q=0, deflate' });
      assert.equal(refused.headers['content-encoding'], undefined, route);
      assert.deepEqual(refused.body, raw.body, route);
    }
  });
});

test('a matching If-None-Match answers 304 with an empty body', async () => {
  await withSidecar(async ({ url }) => {
    for (const route of ['/board.js', '/board.css', '/sidecar-bridge.js', '/']) {
      const { headers } = await httpGet(`${url}${route}`);
      const etag = headers.etag;
      for (const candidate of [etag, `W/${etag}`, `"0000000000000000", ${etag}`, '*']) {
        const res = await httpGet(`${url}${route}`, { 'If-None-Match': candidate });
        assert.equal(res.status, 304, `${route} ${candidate}`);
        assert.equal(res.headers.etag, etag, `${route} ${candidate}`);
        assert.equal(res.headers.vary, 'Accept-Encoding', `${route} ${candidate}`);
        assert.equal(res.headers['cache-control'], 'no-cache', `${route} ${candidate}`);
        assert.equal(res.body.length, 0, `${route} ${candidate}`);
      }
      const stale = await httpGet(`${url}${route}`, { 'If-None-Match': '"0000000000000000"' });
      assert.equal(stale.status, 200, route);
      assert.ok(stale.body.length > 0, route);
    }
  });
});

test('readStaticAsset re-reads only when (mtimeMs, size) moved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-static-cache-'));
  try {
    const file = path.join(dir, 'asset.js');
    fs.writeFileSync(file, 'const a = 1;\n');
    const first = readStaticAsset(file);
    assert.equal(readStaticAsset(file), first, 'unchanged stat must reuse the cached entry');
    assert.deepEqual(gunzipSync(first.gzip).toString('utf8'), 'const a = 1;\n');

    // Same content, newer mtime: re-read happens, but the content hash keeps the ETag stable.
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    const touched = readStaticAsset(file);
    assert.notEqual(touched, first);
    assert.equal(touched.etag, first.etag);

    fs.writeFileSync(file, 'const a = 2;\nconst b = 3;\n');
    const changed = readStaticAsset(file);
    assert.notEqual(changed.etag, first.etag);
    assert.equal(changed.raw.toString('utf8'), 'const a = 2;\nconst b = 3;\n');
    assert.equal(gunzipSync(changed.gzip).toString('utf8'), changed.raw.toString('utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
