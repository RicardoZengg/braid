import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  collectLiveDshTitles,
  extractDshSessionTitle,
  normalizeAbsoluteCwd,
  resolveControlScope,
  resolveSessionCwd,
  resolveSessionId,
} from './session-resolve.mjs';

const DSH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DSH_DIR, '..');
const SKILLS_ROOT = path.join(REPO_ROOT, 'skills');
const PROVIDER_NAME = 'braid';
const BUNDLED_SKILL_RANK = 600;

export const name = 'braid';

function nativeBinary() {
  const override = process.env.BRAID_BIN_NATIVE?.trim();
  const file = process.platform === 'win32' ? 'braid.exe' : 'braid';
  const candidates = override
    ? [path.resolve(override)]
    : [
        path.join(REPO_ROOT, 'native', `${process.platform}-${process.arch}`, file),
        path.join(REPO_ROOT, 'rust', 'target', 'release', file),
        path.join(REPO_ROOT, 'rust', 'target', 'debug', file),
      ];
  const binary = candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!binary) throw new Error('Native braid binary not found. Set BRAID_BIN_NATIVE.');
  return binary;
}

function braidHome() {
  return path.resolve(
    process.env.BRAID_HOME || process.env.BRAID_CONFIG_DIR || path.join(os.homedir(), '.braid')
  );
}

function parseSkillMarkdown(raw, fallbackName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  if (!match) {
    return { name: fallbackName, description: `Braid skill (${fallbackName})`, body: raw };
  }
  const [, frontmatter, body] = match;
  const descMatch = /^description:\s*(.+)$/mu.exec(frontmatter);
  const userInvocable = !/^user-invocable:\s*false\s*$/mu.test(frontmatter);
  return {
    name: fallbackName,
    description: descMatch
      ? descMatch[1].trim().replace(/^["']|["']$/gu, '')
      : `Braid skill (${fallbackName})`,
    userInvocable,
    body,
  };
}

function normalizeSkillPath(p) {
  return String(p || '').replaceAll('\\', '/');
}

function hydrateSkillBody(body, skillDir) {
  return body
    .replaceAll('<skill-dir>', normalizeSkillPath(skillDir))
    .replaceAll('<plugin-root>', normalizeSkillPath(REPO_ROOT));
}

function readGlobalConfigSafe() {
  try {
    return JSON.parse(fs.readFileSync(path.join(braidHome(), 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}

function loadSkillCandidates() {
  if (!fs.existsSync(SKILLS_ROOT)) return [];
  const cfg = readGlobalConfigSafe();
  const candidates = [];
  for (const entry of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const targetId = entry.name.replace(/^braid-/u, '');
    if (targetId !== 'jobs' && cfg?.agents?.[targetId]?.enabled === false) continue;
    const skillDir = path.join(SKILLS_ROOT, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    try {
      const raw = fs.readFileSync(skillFile, 'utf8');
      const exposedName = entry.name.startsWith('braid-') ? entry.name : `braid-${entry.name}`;
      const parsed = parseSkillMarkdown(raw, exposedName);
      candidates.push({
        name: parsed.name,
        description: parsed.description,
        invocation: {
          modelInvocable: true,
          userInvocable: parsed.userInvocable !== false,
        },
        provider: PROVIDER_NAME,
        source: 'bundled',
        resourceBase: { kind: 'directory', path: skillDir },
        rank: BUNDLED_SKILL_RANK,
        locator: pathToFileURL(skillFile),
        _skillFile: skillFile,
      });
    } catch {}
  }
  return candidates;
}

function rpc(method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n';
}

function rpcResult(stdout) {
  const response = JSON.parse(stdout);
  if (response.error) throw new Error(response.error.message);
  if (response.id !== 1 || !response.result) throw new Error('Invalid braid mcp response.');
  return response.result;
}

// Cordis discovers tools synchronously. Calls use separate stdio sessions so caller facts never mix.
function listTools() {
  const stdout = execFileSync(nativeBinary(), ['mcp'], {
    windowsHide: true,
    input: rpc('tools/list', {}),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 5000,
  });
  return rpcResult(stdout).tools;
}

async function callTool(name, args, sessionId, title, signal) {
  const input = rpc('tools/call', { name, arguments: args });
  const options = {
    windowsHide: true,
    signal,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      BRAID_CALLER_HOST: 'dsh',
      BRAID_CALLER_SESSION_ID: sessionId || '',
      BRAID_CALLER_SESSION_TITLE: title || '',
    },
  };
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(nativeBinary(), ['mcp'], options, (err, output) => {
      if (err) reject(new Error('Native braid mcp call failed.'));
      else resolve(output);
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
  return rpcResult(stdout);
}

function buildDshToolParameters(inputSchema) {
  const required = (inputSchema.required || []).filter((key) => key !== 'cwd');
  return {
    type: 'object',
    additionalProperties: false,
    properties: inputSchema.properties || {},
    ...(required.length ? { required } : {}),
  };
}

function registerBraidTool(toolCtx, toolDef) {
  toolCtx.tools.register({
    name: toolDef.name,
    description: toolDef.description,
    parameters: buildDshToolParameters(toolDef.inputSchema),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          output: { type: 'string' },
        },
        required: ['ok', 'output'],
      },
      render: (_args, value) => [{ type: 'text', text: value.output }],
    },
    async execute(args, exec) {
      const cwd = args?.cwd || resolveSessionCwd(toolCtx, exec?.agent);
      if (!cwd) {
        return {
          ok: false,
          output: 'Error: Could not resolve workspace cwd from active DSH session.',
        };
      }
      const sessionId = resolveSessionId(exec?.agent);
      const title =
        extractDshSessionTitle(exec?.agent?.session) ||
        extractDshSessionTitle(toolCtx.get?.('sessions')?.get?.(sessionId));
      try {
        const res = await callTool(toolDef.name, { ...args, cwd }, sessionId, title, exec?.signal);
        return { ok: !res.isError, output: res.content?.map((c) => c.text).join('\n') || '' };
      } catch (err) {
        return { ok: false, output: `Error: ${err.message}` };
      }
    },
  });
}

function parseCtlInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return { ok: true, payload: { action: 'list' } };
  if (trimmed.startsWith('{')) {
    try {
      return { ok: true, payload: JSON.parse(trimmed) };
    } catch (err) {
      return { ok: false, error: `Invalid JSON payload for /braid-ctl: ${err.message}` };
    }
  }
  const [action = 'list', ...rest] = trimmed.split(/\s+/u);
  return { ok: true, payload: { action, id: rest.join(' ') } };
}

function createSidecar() {
  let child;
  let ready;
  let disposed = false;

  function start() {
    const token = randomBytes(32).toString('hex');
    const proc = spawn(nativeBinary(), ['sidecar', '--host', 'dsh', '--port', '0'], {
      env: { ...process.env, ANTIGRAVITY_SIDECAR_UI_TOKEN: token },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child = proc;
    const stop = () => proc.kill();
    process.once('exit', stop);
    return new Promise((resolve, reject) => {
      const lines = createInterface({ input: proc.stdout });
      const fail = () => {
        clearTimeout(timer);
        process.off('exit', stop);
        if (child === proc) child = ready = null;
        reject(new Error('Native sidecar unavailable.'));
      };
      const timer = setTimeout(() => {
        stop();
        fail();
      }, 10000);
      proc.once('error', fail);
      proc.once('exit', fail);
      lines.on('line', (line) => {
        const match = /^\[sidecar\] listening on 127\.0\.0\.1:(\d{1,5})$/u.exec(line);
        if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) return;
        clearTimeout(timer);
        lines.close();
        proc.unref();
        proc.stdout.unref?.();
        resolve({ base: `http://127.0.0.1:${match[1]}`, token });
      });
    });
  }

  async function request(route, body, signal) {
    if (disposed) throw new Error('Sidecar disposed.');
    const { base, token } = await (ready ??= start());
    if (disposed) throw new Error('Sidecar disposed.');
    return fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-sidecar-token': token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal,
    });
  }

  async function post(route, body) {
    const res = await request(route, body, AbortSignal.timeout(65000));
    if (!res.ok) throw new Error('Sidecar host request failed.');
    return res.json();
  }

  return {
    request,
    post,
    async newestWorkspace() {
      const data = await post('/api/ctl', { action: 'trajectories:list' });
      return normalizeAbsoluteCwd(data.trajectories[0]?.workspace_root);
    },
    dispose() {
      disposed = true;
      child?.kill();
    },
  };
}

function ctlJson(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

async function syncDeleted(ctx, sidecar, scope) {
  const persistence = ctx.get?.('sessionPersistence');
  if (typeof persistence?.stat !== 'function') return;
  const sessions = ctx.get?.('sessions');
  const route = '/api/dsh/sync_deleted';
  let next = await sidecar.post(route, {
    ...scope,
    liveSessionIds: [...(sessions?.keys?.() ?? [])],
  });
  while (next.probe) {
    const id = next.probe;
    const fact = { list: typeof persistence.list === 'function' };
    try {
      fact.stat = (await persistence.stat(id)) ? 'present' : 'empty';
    } catch (err) {
      fact.stat = err?.code === 'ENOENT' ? 'ENOENT' : 'error';
      if (/not[_ ]found/iu.test(err?.message)) fact.message = 'not_found';
    }
    fact.live = Boolean(sessions?.has?.(id) || sessions?.get?.(id));
    fact.stored_count = persistence.sessions?.size || 0;
    fact.live_count = sessions?.size || 0;
    next = await sidecar.post(route, { attemptId: next.attemptId, fact });
  }
}

function injector(sessions, session) {
  for (const method of ['injectMessage', 'appendMessage', 'inject', 'append']) {
    if (typeof session?.[method] === 'function') return session[method].bind(session);
  }
  if (session && typeof sessions?.injectMessage === 'function')
    return sessions.injectMessage.bind(sessions);
  return null;
}

async function deliverReports(ctx, sidecar, scope) {
  const sessions = ctx.get?.('sessions');
  const available = Object.create(null);
  for (const [id, session] of sessions?.entries?.() ?? []) {
    available[id] = Boolean(injector(sessions, session));
  }
  let next = await sidecar.post('/api/dsh/reports/claim', { ...scope, sessions: available });
  while (next.send) {
    let delivered = false;
    try {
      const session = sessions.get(next.send.sessionId);
      const inject = injector(sessions, session);
      if (inject) {
        const result = await inject({ ...next.send, session });
        delivered = result !== false && result?.ok !== false;
      }
    } catch {}
    next = await sidecar.post('/api/dsh/reports/ack', { attemptId: next.attemptId, delivered });
  }
  return next.pending;
}

// A wake-up file carries no report data. Rust selects and claims work on connect and on changes.
function watchReports(ctx, sidecar) {
  const marker = path.join(braidHome(), '.dsh-report');
  let retry;
  let disposed = false;
  async function sweep(attempt = 0) {
    if (disposed) return;
    clearTimeout(retry);
    try {
      if (!(await deliverReports(ctx, sidecar, { allWorkspaces: true }))) return;
    } catch {}
    if (!disposed && attempt < 6) {
      retry = setTimeout(() => sweep(attempt + 1), Math.min(60000, 2000 * 2 ** attempt)).unref();
    }
  }
  const wake = (stat) => {
    if (stat.nlink) void sweep();
  };
  fs.watchFile(marker, { persistent: false, interval: 250 }, wake);
  if (fs.existsSync(marker)) void sweep();
  return () => {
    disposed = true;
    clearTimeout(retry);
    fs.unwatchFile(marker, wake);
  };
}

async function control(ctx, sidecar, payload, cwd, signal) {
  const { action, sessionId } = payload;
  const titles = collectLiveDshTitles(ctx);
  const route = '/api/ctl?' + new URLSearchParams(cwd ? { workspace: cwd } : {});
  return sidecar.request(
    route,
    {
      ...payload,
      callerSessionTitle: titles[`dsh:${sessionId}`],
      liveTitles: ['list', 'trajectory:jobs', 'trajectories:list'].includes(action)
        ? titles
        : undefined,
    },
    signal
  );
}

async function handleBraidCtlFetch(ctx, sidecar, req) {
  let payload;
  try {
    payload = await req.json();
  } catch {
    return ctlJson({ ok: false, error: 'Invalid JSON request body.' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ctlJson({ ok: false, error: 'Request body must be a JSON object.' }, 400);
  }
  const action = (payload.action = String(payload.action || 'list').trim());
  payload.sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
  const trajectoryId = typeof payload.trajectoryId === 'string' ? payload.trajectoryId.trim() : '';
  payload.trajectoryId = trajectoryId;
  const scope = await resolveControlScope(ctx, payload, sidecar.newestWorkspace);
  if (scope.error) return ctlJson({ ok: false, error: scope.error }, scope.status);
  if (scope.fallback && !scope.cwd) {
    return ctlJson({
      ok: true,
      workspace: '',
      jobs: [],
      session_titles: {},
      resolved_session_id: null,
    });
  }
  const target = trajectoryId ? { trajectoryId } : { workspace: scope.cwd };
  // Unavailable Cordis APIs must not break the board read that triggered reconciliation.
  if (action === 'list' || action === 'trajectories:list') {
    await syncDeleted(ctx, sidecar, action === 'list' ? target : { allWorkspaces: true }).catch(
      () => {}
    );
  }
  if (action === 'list' || (action === 'detail' && !payload.executionId)) {
    await deliverReports(ctx, sidecar, target).catch(() => {});
  }
  const res = await control(ctx, sidecar, payload, scope.cwd, req.signal);
  if (action !== 'list' || !scope.fallback || !res.ok) return res;
  return ctlJson({ ...(await res.json()), resolved_session_id: scope.resolved });
}

async function handleBraidEventsFetch(ctx, sidecar, req) {
  const params = new URL(req.url, 'http://127.0.0.1').searchParams;
  const trajectoryId = params.get('trajectoryId')?.trim();
  const scope = await resolveControlScope(
    ctx,
    {
      action: 'list',
      trajectoryId,
      sessionId: params.get('sessionId')?.trim(),
      fallbackLatest: ['1', 'true'].includes(params.get('fallbackLatest')),
    },
    sidecar.newestWorkspace
  );
  if (scope.error) return ctlJson({ ok: false, error: scope.error }, scope.status);
  if (!trajectoryId && !scope.cwd)
    return ctlJson({ ok: false, error: 'Unknown DSH session.' }, 404);
  const query = new URLSearchParams(trajectoryId ? { trajectoryId } : { workspace: scope.cwd });
  if (params.has('clientId')) query.set('clientId', params.get('clientId'));
  const res = await sidecar.request(`/api/events?${query}`, null, req.signal);
  if (!res.ok) return res;
  const reader = res.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        if (!req.signal.aborted) throw err;
        controller.close();
      }
    },
    cancel: () => reader.cancel(),
  });
  return new Response(stream, { headers: res.headers });
}

function registerBraidCtlApi(ctx, sidecar) {
  const api = ctx.connection?.fetch;
  ctx.effect(() => {
    const proxy = (handler) => (req) =>
      handler(ctx, sidecar, req).catch(() =>
        ctlJson({ ok: false, error: 'Native braid sidecar unavailable.' }, 503)
      );
    const ctl = api?.register?.({
      path: '/api/braid/ctl',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: proxy(handleBraidCtlFetch),
    });
    const events = api?.register?.({
      path: '/api/braid/events',
      methods: ['GET'],
      fetch: proxy(handleBraidEventsFetch),
    });
    const stop = watchReports(ctx, sidecar);
    return () => {
      stop();
      sidecar.dispose();
      ctl?.();
      events?.();
    };
  }, 'braid: sidebar control API');
}

function registerBraidCtlCommand(cmdCtx, connected) {
  cmdCtx.commands.register({
    name: 'braid-ctl',
    description: 'Query or cancel Braid workspace delegation jobs for the sidebar UI',
    input: {
      hint: '{"action":"list"}',
    },
    recordInput: false,
    async handler({ agent, rawInput }) {
      const cwd = resolveSessionCwd(cmdCtx, agent);
      if (!cwd) {
        return {
          kind: 'error',
          text: JSON.stringify({
            ok: false,
            error: 'Could not resolve workspace cwd from active DSH session.',
          }),
        };
      }
      const parsed = parseCtlInput(rawInput);
      if (!parsed.ok) {
        return {
          kind: 'error',
          text: JSON.stringify({ ok: false, error: parsed.error }),
        };
      }
      const active = connected();
      const sidecar = active || createSidecar();
      try {
        const res = await control(
          cmdCtx,
          sidecar,
          { ...parsed.payload, sessionId: resolveSessionId(agent) },
          cwd
        );
        return { kind: res.ok ? 'success' : 'error', text: await res.text() };
      } catch {
        return {
          kind: 'error',
          text: JSON.stringify({ ok: false, error: 'Native braid sidecar unavailable.' }),
        };
      } finally {
        if (!active) sidecar.dispose();
      }
    },
  });
}

export function apply(ctx) {
  ctx.inject(['skills'], (skillCtx) => {
    const provider = {
      name: PROVIDER_NAME,
      list: async () => loadSkillCandidates(),
      async get(candidate) {
        const skillFile = candidate._skillFile;
        const raw = fs.readFileSync(skillFile, 'utf8');
        const parsed = parseSkillMarkdown(raw, candidate.name);
        const skillDir = candidate.resourceBase?.path || path.dirname(skillFile);
        return {
          name: parsed.name,
          description: parsed.description,
          invocation: candidate.invocation,
          provider: PROVIDER_NAME,
          source: 'bundled',
          resourceBase: candidate.resourceBase,
          content: hydrateSkillBody(parsed.body, skillDir),
        };
      },
    };
    skillCtx.effect(
      () => skillCtx.skills.registerProvider(() => provider),
      'braid: skills provider'
    );
  });

  ctx.inject(['tools'], (toolCtx) => {
    for (const toolDef of listTools()) {
      registerBraidTool(toolCtx, toolDef);
    }
  });

  let sidecar;
  ctx.inject(['commands'], (cmdCtx) => {
    registerBraidCtlCommand(cmdCtx, () => sidecar);
  });

  ctx.inject(['connection'], (connCtx) => {
    sidecar = createSidecar();
    registerBraidCtlApi(connCtx, sidecar);
  });
}

export default { name, apply };
