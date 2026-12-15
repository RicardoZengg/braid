import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callTool, TOOLS } from '../src/mcp/tools.mjs';
import { CONFIGURABLE_AGENT_IDS, isAgentEnabled, loadEffectiveConfig } from '../src/config.mjs';
import {
  executeControlAction,
  GLOBAL_CONTROL_ACTIONS,
  resolveControlWorkspace,
} from '../src/control-actions.mjs';
import {
  hasTrajectoryById,
  listAllTrajectories,
  resolveTrajectoryDirById,
  resolveTrajectoryWorkspaceById,
} from '../src/job-manage.mjs';
import { createDshDeletedProbe, reconcileDeletedHostSessions } from '../src/host-session-sync.mjs';
import { reconcileDshReportReinject, watchDshReportReinject } from '../src/dsh-report-reinject.mjs';
import { createSidecarSseHub } from '../src/sidecar/sse.mjs';

const DSH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DSH_DIR, '..');
const BRAID_BIN = path.join(REPO_ROOT, 'bin', 'braid.mjs');
const SKILLS_ROOT = path.join(REPO_ROOT, 'skills');
const PROVIDER_NAME = 'braid';
const BUNDLED_SKILL_RANK = 600;

export const name = 'braid';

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

const AGENT_ID_SET = new Set(CONFIGURABLE_AGENT_IDS);

function readGlobalConfigSafe() {
  try {
    return loadEffectiveConfig().config;
  } catch {
    return null;
  }
}

function skillTargetId(entryName) {
  const bare = entryName.startsWith('braid-') ? entryName.slice('braid-'.length) : entryName;
  return AGENT_ID_SET.has(bare) ? bare : null;
}

function loadSkillCandidates() {
  if (!fs.existsSync(SKILLS_ROOT)) return [];
  const cfg = readGlobalConfigSafe();
  const candidates = [];
  for (const entry of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const targetId = skillTargetId(entry.name);
    if (targetId && !isAgentEnabled(cfg, targetId)) continue;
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

function resolveSessionCwd(ctx, agent) {
  const fromHeader = agent?.session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader;
  const fromPolicy = ctx.get?.('sandboxPolicy')?.workspaceRoot;
  if (typeof fromPolicy === 'string' && fromPolicy.trim()) return fromPolicy;
  return null;
}

function resolveSessionId(agent) {
  const direct = agent?.session?.id || agent?.session?.header?.id || null;
  return typeof direct === 'string' && direct.trim() ? direct.trim() : null;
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
      const sessionTitle = extractDshSessionTitle(
        exec?.agent?.session || (sessionId ? toolCtx.get?.('sessions')?.get?.(sessionId) : null)
      );
      const env = {
        BRAID_CALLER_HOST: 'dsh',
        ...(sessionId ? { BRAID_CALLER_SESSION_ID: sessionId } : {}),
        ...(sessionTitle ? { BRAID_CALLER_SESSION_TITLE: sessionTitle } : {}),
      };
      const res = await callTool(BRAID_BIN, toolDef.name, { ...args, cwd }, { env });
      const text = res.content?.map((c) => c.text).join('\n') || '';
      return { ok: !res.isError, output: text };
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

function ctlJsonResponse(kind, body) {
  return { kind, text: JSON.stringify(body) };
}

async function runCtlAction(
  cwd,
  sessionId,
  payload,
  liveTitles = {},
  trajectoryDir = null,
  connCtx = null
) {
  const action = String(payload?.action || 'list').trim();
  if (connCtx) {
    await syncDeletedSessions(connCtx, cwd, action);
    await reinjectFinishedReports(connCtx, cwd, action, trajectoryDir);
  }
  return executeControlAction({
    action,
    workspace: cwd,
    trajectoryDir,
    sessionId,
    payload: payload || {},
    liveTitles,
    currentHost: 'dsh',
  });
}

// A finished DSH delegation must land back in its own conversation exactly once, and a broken
// host API must never fail the board read that triggered the sweep.
async function reinjectFinishedReports(connCtx, cwd, action, trajectoryDir) {
  if (action !== 'list' && action !== 'detail') return;
  try {
    await reconcileDshReportReinject({ connCtx, workspace: cwd, trajectoryDir });
  } catch {}
}

// A deleted DSH conversation takes its delegated history (archived turns included) with it, but
// the sweep is best-effort: a broken probe must never fail the read that triggered it.
async function syncDeletedSessions(connCtx, cwd, action) {
  if (action !== 'list' && action !== 'trajectories:list') return;
  try {
    await reconcileDeletedHostSessions({
      host: 'dsh',
      workspace: cwd,
      allWorkspaces: action === 'trajectories:list',
      liveSessionIds: connCtx.get?.('sessions'),
      probeDeleted: createDshDeletedProbe(connCtx),
    });
  } catch {}
}

async function dispatchCtlAction(cwd, sessionId, payload) {
  const res = await runCtlAction(cwd, sessionId, payload);
  return ctlJsonResponse(res.ok ? 'success' : 'error', res.body);
}

function normalizeAbsoluteCwd(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && path.isAbsolute(trimmed) ? trimmed : null;
}

function extractDshSessionTitle(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw =
    obj.header?.title ||
    obj.header?.customTitle ||
    obj.header?.name ||
    obj.title ||
    obj.name ||
    obj.header?.summary ||
    '';
  const clean = String(raw).trim();
  return clean ? clean.slice(0, 120) : null;
}

function collectLiveDshTitles(ctx) {
  const map = {};
  const liveMap = ctx?.get?.('sessions');
  if (!liveMap || typeof liveMap.entries !== 'function') return map;
  for (const [id, sess] of liveMap.entries()) {
    const title = extractDshSessionTitle(sess);
    if (id && title) map[`dsh:${id}`] = title;
  }
  return map;
}

async function resolveRecordedSessionCwd(ctx, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return null;
  const live = ctx.get?.('sessions')?.get?.(id);
  const liveCwd = normalizeAbsoluteCwd(live?.header?.cwd);
  if (liveCwd) return liveCwd;
  const persistence = ctx.get?.('sessionPersistence');
  if (typeof persistence?.stat !== 'function') return null;
  try {
    const stored = await persistence.stat(id);
    return normalizeAbsoluteCwd(stored?.header?.cwd);
  } catch {
    return null;
  }
}

function ctlHttpJson(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function sessionUpdatedAt(sess) {
  const header = sess?.header;
  const raw = sess?.updatedAt ?? sess?.updated_at ?? header?.updatedAt ?? header?.updated_at;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Sessionless fallback (DSH left sidebar `main` slot passes no `sessionId`): resolve the most
 * recently updated live session cwd, then the sandbox workspace root, then the newest trajectory.
 * Returns the resolved session id too, so the client can pin reads/writes to it.
 */
function resolveLatestWorkspaceCwd(ctx) {
  const liveMap = ctx?.get?.('sessions');
  if (liveMap && typeof liveMap.entries === 'function') {
    let best = null;
    let bestId = null;
    let bestAt = -1;
    for (const [id, sess] of liveMap.entries()) {
      const cwd = normalizeAbsoluteCwd(sess?.header?.cwd);
      if (!cwd) continue;
      const at = sessionUpdatedAt(sess);
      if (at > bestAt) {
        best = cwd;
        bestId = id;
        bestAt = at;
      }
    }
    if (best) return { cwd: best, sessionId: bestId || null };
  }
  const policyCwd = normalizeAbsoluteCwd(ctx?.get?.('sandboxPolicy')?.workspaceRoot);
  if (policyCwd) return { cwd: policyCwd, sessionId: null };
  try {
    const trajs = listAllTrajectories();
    const newest = [...trajs].sort((a, b) =>
      String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''))
    )[0];
    if (newest?.id) {
      return { cwd: resolveTrajectoryWorkspaceById(newest.id) || null, sessionId: null };
    }
  } catch {
    /* no trajectory storage yet */
  }
  return { cwd: null, sessionId: null };
}

const PUSH_CONTROL_ACTIONS = new Set([
  'cancel',
  'delete',
  'archive',
  'continue',
  'restart',
  'handoff',
  'worktree:cleanup',
  'workflow:approve',
  'settings:patch',
  'config',
]);

// Actions that change one workspace's jobs. `fallbackLatest` resolves a different workspace on
// every request, so these must carry an explicit sessionId or the pinned trajectoryId instead.
const WORKSPACE_WRITE_ACTIONS = new Set([
  'cancel',
  'delete',
  'archive',
  'continue',
  'restart',
  'handoff',
  'worktree:cleanup',
  'workflow:approve',
]);

// DSH UI refreshes instantly from `/api/braid/events` instead of polling after each mutation.
function pushControlChange(sseHub, cwd, action, res, { before = null, trajectoryDir = null } = {}) {
  if (!res.ok) return;
  if (action === 'trajectory:delete') {
    if (res.body?.trajectory_dir) sseHub.releaseDirWatcher(res.body.trajectory_dir);
    // Only clients on the deleted trajectory's repo family need to refresh.
    const dirKeys =
      before?.ok && before.workspace
        ? sseHub.resolveFamilyDirKeys(before.workspace)
        : [res.body?.trajectory_dir].filter(Boolean);
    sseHub.notifyTrajectoriesChanged('trajectory:delete', { dirKeys });
    return;
  }
  if (!PUSH_CONTROL_ACTIONS.has(action)) return;
  if (cwd) sseHub.notifyWorkspace(cwd, action);
  else if (trajectoryDir) sseHub.notifyTrajectoriesChanged(action, { dirKeys: [trajectoryDir] });
  else sseHub.notifyTrajectoriesChanged(action);
}

// Global actions that still read or write ONE workspace: sessionless Workbench/Settings must
// resolve the active workspace instead of leaking the daemon `process.cwd()`.
const WORKSPACE_SCOPED_GLOBAL_ACTIONS = new Set([
  'trajectories:list',
  'trajectory:delete',
  'models',
  'settings:get',
  'settings:patch',
  'doctor',
  'usage',
]);

async function resolveGlobalActionCwd(connCtx, action, sessionId, payload) {
  const fromSession = sessionId ? await resolveRecordedSessionCwd(connCtx, sessionId) : null;
  if (fromSession || !WORKSPACE_SCOPED_GLOBAL_ACTIONS.has(action)) return fromSession;
  const trajId = String(payload?.trajectoryId || '').trim();
  return (
    (trajId ? resolveTrajectoryWorkspaceById(trajId) : null) ||
    resolveLatestWorkspaceCwd(connCtx).cwd ||
    null
  );
}

async function handleGlobalCtlAction(connCtx, sseHub, action, sessionId, payload) {
  const cwd = await resolveGlobalActionCwd(connCtx, action, sessionId, payload);
  const liveTitles = action === 'trajectories:list' ? collectLiveDshTitles(connCtx) : {};
  const trajId = String(payload?.trajectoryId || payload?.id || '').trim();
  const deleting = action === 'trajectory:delete' && trajId && !payload?.dryRun;
  const before = deleting
    ? resolveControlWorkspace({ workspace: cwd, trajectoryId: trajId })
    : null;
  // Windows refuses to rename a watched directory, so release the watcher BEFORE deleting and
  // restore it when the deletion is refused. The deleted dir is not the isolated control dir.
  const targetDir = deleting ? resolveTrajectoryDirById(trajId) : null;
  if (targetDir) sseHub.releaseDirWatcher(targetDir);
  let res;
  try {
    res = await runCtlAction(cwd, sessionId || null, payload, liveTitles, null, connCtx);
  } catch (err) {
    if (targetDir) sseHub.ensureDirWatchers(targetDir);
    throw err;
  }
  if (!res.ok && targetDir) sseHub.ensureDirWatchers(targetDir);
  pushControlChange(sseHub, cwd, action, res, { before });
  return ctlHttpJson(res.body, res.status);
}

async function handleBraidCtlFetch(connCtx, sseHub, req) {
  let payload;
  try {
    payload = await req.json();
  } catch {
    return ctlHttpJson({ ok: false, error: 'Invalid JSON request body.' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ctlHttpJson({ ok: false, error: 'Request body must be a JSON object.' }, 400);
  }
  const action = String(payload.action || 'list').trim();
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
  if (GLOBAL_CONTROL_ACTIONS.has(action)) {
    return handleGlobalCtlAction(connCtx, sseHub, action, sessionId, payload);
  }
  const liveTitles = collectLiveDshTitles(connCtx);
  if (typeof payload.trajectoryId === 'string' && payload.trajectoryId.trim()) {
    const trajId = payload.trajectoryId.trim();
    // Legacy dirs may have `workspace_root: null`; resolveControlWorkspace then pins the dir.
    const resolved = resolveControlWorkspace({
      workspace: sessionId ? await resolveRecordedSessionCwd(connCtx, sessionId) : null,
      trajectoryId: trajId,
      action,
    });
    if (!resolved.ok) {
      if (action === 'trajectory:jobs' && hasTrajectoryById(trajId)) {
        return ctlHttpJson({ ok: true, workspace: '', jobs: [], session_titles: {} }, 200);
      }
      return ctlHttpJson({ ok: false, error: resolved.error }, 404);
    }
    const res = await runCtlAction(
      resolved.workspace,
      sessionId || null,
      payload,
      liveTitles,
      resolved.trajectoryDir,
      connCtx
    );
    pushControlChange(sseHub, resolved.workspace, action, res, {
      trajectoryDir: resolved.trajectoryDir,
    });
    return ctlHttpJson(res.body, res.status);
  }
  if (!sessionId) {
    return handleSessionlessCtl(connCtx, sseHub, action, payload, liveTitles);
  }
  const cwd = await resolveRecordedSessionCwd(connCtx, sessionId);
  if (!cwd) {
    return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
  }
  const res = await runCtlAction(cwd, sessionId, payload, liveTitles, null, connCtx);
  pushControlChange(sseHub, cwd, action, res);
  return ctlHttpJson(res.body, res.status);
}

// `fallbackLatest` resolves the newest live session; the resolved id is echoed so the client can
// pin subsequent reads/writes instead of re-resolving "latest" on every request.
async function handleSessionlessCtl(connCtx, sseHub, action, payload, liveTitles) {
  if (payload.fallbackLatest !== true) {
    return ctlHttpJson({ ok: false, error: 'Missing sessionId.' }, 400);
  }
  if (WORKSPACE_WRITE_ACTIONS.has(action)) {
    return ctlHttpJson(
      { ok: false, error: 'Mutating actions need a sessionId or trajectoryId.' },
      400
    );
  }
  const fallback = resolveLatestWorkspaceCwd(connCtx);
  if (!fallback.cwd) {
    return ctlHttpJson(
      { ok: true, workspace: '', jobs: [], session_titles: {}, resolved_session_id: null },
      200
    );
  }
  const res = await runCtlAction(fallback.cwd, null, payload, liveTitles, null, connCtx);
  if (action === 'list' && res.ok) {
    res.body = { ...res.body, resolved_session_id: fallback.sessionId || null };
  }
  pushControlChange(sseHub, fallback.cwd, action, res);
  return ctlHttpJson(res.body, res.status);
}

// Same session-isolation rules as `/api/braid/ctl`: never stream another session's workspace.
async function handleBraidEventsFetch(connCtx, sseHub, req) {
  const url = new URL(req.url || '/api/braid/events', 'http://127.0.0.1');
  const clientId = String(url.searchParams.get('clientId') || '').trim() || null;
  const trajectoryId = String(url.searchParams.get('trajectoryId') || '').trim();
  if (trajectoryId) {
    const trajCwd = resolveTrajectoryWorkspaceById(trajectoryId);
    if (!trajCwd) {
      return ctlHttpJson({ ok: false, error: 'Unknown or invalid trajectoryId.' }, 404);
    }
    return sseHub.createWebStreamResponse({ workspace: trajCwd, clientId, signal: req.signal });
  }
  const sessionId = String(url.searchParams.get('sessionId') || '').trim();
  if (sessionId) {
    const cwd = await resolveRecordedSessionCwd(connCtx, sessionId);
    if (!cwd) {
      return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
    }
    return sseHub.createWebStreamResponse({ workspace: cwd, clientId, signal: req.signal });
  }
  const fallbackLatest = url.searchParams.get('fallbackLatest');
  if (fallbackLatest !== '1' && fallbackLatest !== 'true') {
    return ctlHttpJson({ ok: false, error: 'Missing sessionId.' }, 400);
  }
  const fallback = resolveLatestWorkspaceCwd(connCtx);
  if (!fallback.cwd) {
    return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
  }
  return sseHub.createWebStreamResponse({ workspace: fallback.cwd, clientId, signal: req.signal });
}

function registerBraidCtlApi(connCtx) {
  const fetchApi = connCtx.connection?.fetch;
  if (typeof fetchApi?.register !== 'function') {
    connCtx.effect?.(() => watchDshReportReinject(connCtx), 'braid: report reinjection');
    return;
  }
  const sseHub = createSidecarSseHub({ maxClients: 2, evictOldest: true });
  connCtx.effect(() => {
    const disposeCtl = fetchApi.register({
      path: '/api/braid/ctl',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (req) => handleBraidCtlFetch(connCtx, sseHub, req),
    });
    const disposeEvents = fetchApi.register({
      path: '/api/braid/events',
      methods: ['GET'],
      fetch: (req) => handleBraidEventsFetch(connCtx, sseHub, req),
    });
    const disposeReports = watchDshReportReinject(connCtx);
    return () => {
      disposeReports();
      disposeCtl?.();
      disposeEvents?.();
      sseHub.close();
    };
  }, 'braid: sidebar control API');
}

function registerBraidCtlCommand(cmdCtx) {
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
      const sessionId = resolveSessionId(agent);
      return dispatchCtlAction(cwd, sessionId, parsed.payload);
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
    for (const toolDef of TOOLS) {
      registerBraidTool(toolCtx, toolDef);
    }
  });

  ctx.inject(['commands'], (cmdCtx) => {
    registerBraidCtlCommand(cmdCtx);
  });

  ctx.inject(['connection'], (connCtx) => {
    registerBraidCtlApi(connCtx);
  });
}

export default { name, apply };
