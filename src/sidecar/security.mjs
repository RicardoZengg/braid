import { createHash, timingSafeEqual } from 'node:crypto';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseExtraAllowedHosts(raw) {
  const out = new Set();
  const src = raw !== undefined ? raw : process.env.BRAID_UI_ALLOWED_HOSTS || '';
  for (const part of String(src).split(',')) {
    const clean = part
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, '');
    if (clean) out.add(clean);
  }
  return out;
}

export function extractHostname(rawHostHeader) {
  const raw = String(rawHostHeader || '')
    .trim()
    .toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    return close > 0 ? raw.slice(1, close) : '';
  }
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(0, colon) : raw;
}

export function isAllowedHostHeader(hostHeader, extraAllowedHosts = undefined) {
  const host = extractHostname(hostHeader);
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) return true;
  const extras = parseExtraAllowedHosts(extraAllowedHosts);
  return extras.has(host);
}

function isAllowedOriginUrl(origin, reqHost, extraAllowedHosts) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true;
  const originHost = extractHostname(parsed.host);
  const reqHostname = extractHostname(reqHost);
  const reqPort = reqHost.includes(':') ? reqHost.slice(reqHost.lastIndexOf(':') + 1) : '';
  const origPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const bothLoopback = LOOPBACK_HOSTS.has(originHost) && LOOPBACK_HOSTS.has(reqHostname);
  if (bothLoopback && (!reqPort || origPort === reqPort)) return true;
  return parseExtraAllowedHosts(extraAllowedHosts).has(originHost);
}

export function isAllowedOriginMutation(req, extraAllowedHosts = undefined) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return false;
  const origin = String(req.headers?.origin || '').trim();
  if (!origin) return true;
  if (origin === 'null') return false;
  const reqHost = String(req.headers?.host || '')
    .trim()
    .toLowerCase();
  return isAllowedOriginUrl(origin, reqHost, extraAllowedHosts);
}

function sha256Buf(text) {
  return createHash('sha256')
    .update(String(text || ''), 'utf8')
    .digest();
}

export function timingSafeTokenMatch(provided, expected) {
  if (!expected) return true;
  if (!provided || typeof provided !== 'string') return false;
  return timingSafeEqual(sha256Buf(provided), sha256Buf(expected));
}

export function extractRequestToken(req, url) {
  const headerTok = req.headers?.['x-sidecar-token'];
  const raw = Array.isArray(headerTok) ? headerTok[0] : headerTok;
  return String(raw || url.searchParams.get('token') || '');
}

export function evaluateSidecarRequest(
  req,
  url,
  { expectedToken = '', strictReadAuth = false, allowedHosts = undefined } = {}
) {
  if (!isAllowedHostHeader(req.headers?.host, allowedHosts)) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden Host header (DNS rebinding guard). Set BRAID_UI_ALLOWED_HOSTS if needed.',
    };
  }
  if (!isAllowedOriginMutation(req, allowedHosts)) {
    return { ok: false, status: 403, error: 'Forbidden cross-origin request.' };
  }
  if (!expectedToken) return { ok: true };
  const method = String(req.method || 'GET').toUpperCase();
  const isApi = url.pathname.startsWith('/api/');
  const mustAuth = (method !== 'GET' && method !== 'HEAD') || (strictReadAuth && isApi);
  if (!mustAuth) return { ok: true };
  const provided = extractRequestToken(req, url);
  if (!timingSafeTokenMatch(provided, expectedToken)) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  return { ok: true };
}
