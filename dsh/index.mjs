import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { callTool, TOOLS } from '../src/mcp/tools.mjs';
import { CONFIGURABLE_AGENT_IDS, isAgentEnabled, loadEffectiveConfig } from '../src/config.mjs';
import {
  executeControlAction,
  isSteerAction,
  GLOBAL_CONTROL_ACTIONS,
  resolveControlWorkspace,
} from '../src/control-actions.mjs';
import { hasTrajectoryById, resolveTrajectoryDirById } from '../src/job-manage.mjs';
import { repoRoot } from '../src/job-store.mjs';
import { isInSameRepoFamily } from '../src/repo-family.mjs';
import { createDshDeletedProbe, reconcileDeletedHostSessions } from '../src/host-session-sync.mjs';
import { reconcileDshReportReinject, watchDshReportReinject } from '../src/dsh-report-reinject.mjs';
import { createSidecarSseHub } from '../src/sidecar/sse.mjs';
import {
  collectLiveDshTitles,
  extractDshSessionTitle,
  normalizeAbsoluteCwd,
  resolveEventsStreamWorkspace,
  resolveGlobalActionCwd,
  resolveLatestWorkspaceCwd,
  resolveRecordedSessionCwd,
  resolveSessionCwd,
  resolveSessionId,
} from './session-resolve.mjs';

const DSH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(DSH_DIR, '..');
const BRAID_BIN = path.join(REPO_ROOT, 'bin', 'braid.mjs');
const SKILLS_ROOT = path.join(REPO_ROOT, 'skills');
const PROVIDER_NAME = 'braid';
const BUNDLED_SKILL_RANK = 600;
const AGENT_ID_SET = new Set(CONFIGURABLE_AGENT_IDS);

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
    if (!(action === 'detail' && payload.executionId))
      await reinjectFinishedReports(connCtx, cwd, action, trajectoryDir);
  }
  return executeControlAction({
    action,
    workspace: cwd,
    trajectoryDir,
    sessionId,
    steerAccess:
      isSteerAction(action) && (sessionId || (connCtx && payload.trajectoryId))
        ? { canSteer: true, global: !sessionId }
        : null,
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

function ctlHttpJson(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

const PUSH_CONTROL_ACTIONS = new Set([
  'send',
  'cancel',
  'delete',
  'archive',
  'steer',
  'continue',
  'restart',
  'handoff',
  'fork',
  'flow:approve',
  'flow:cancel',
  'flow:rerun',
  'callback:retry',
  'worktree:cleanup',
  'session:note',
]);

// Actions that change one workspace's jobs. `fallbackLatest` resolves a different workspace on
// every request, so these must carry an explicit sessionId or the pinned trajectoryId instead.
const WORKSPACE_WRITE_ACTIONS = new Set([
  'send',
  'cancel',
  'delete',
  'archive',
  'steer',
  'continue',
  'restart',
  'handoff',
  'fork',
  'flow:approve',
  'flow:cancel',
  'flow:rerun',
  'callback:retry',
  'worktree:cleanup',
]);

// DSH UI refreshes instantly from `/api/braid/events` instead of polling after each mutation.
function pushControlChange(sseHub, cwd, action, res, { before = null, trajectoryDir = null } = {}) {
  if (!res.ok || (action === 'steer' && !res.body.claimed)) return;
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
  if (['settings:patch', 'config', 'routing:reset'].includes(action)) {
    sseHub.notifyTrajectoriesChanged(action);
    return;
  }
  if (!PUSH_CONTROL_ACTIONS.has(action)) return;
  if (cwd) sseHub.notifyWorkspace(cwd, action);
  else if (trajectoryDir) sseHub.notifyTrajectoriesChanged(action, { dirKeys: [trajectoryDir] });
  else sseHub.notifyTrajectoriesChanged(action);
}

async function handleGlobalCtlAction(connCtx, sseHub, action, sessionId, payload) {
  if (action === 'worktree:preflight' && sessionId) {
    const bound = await resolveRecordedSessionCwd(connCtx, sessionId);
    if (!bound) {
      return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
    }
  }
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
  const isFamilyBound =
    action === 'flow:approve' ||
    action === 'flow:cancel' ||
    action === 'flow:rerun' ||
    action === 'worktree:cleanup';
  if (isFamilyBound && sessionId) {
    const boundWorkspace = await resolveRecordedSessionCwd(connCtx, sessionId);
    if (!boundWorkspace) {
      return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
    }
    const res = await runCtlAction(boundWorkspace, sessionId, payload, liveTitles, null, connCtx);
    pushControlChange(sseHub, boundWorkspace, action, res);
    return ctlHttpJson(res.body, res.status);
  }
  if (typeof payload.trajectoryId === 'string' && payload.trajectoryId.trim()) {
    const trajId = payload.trajectoryId.trim();
    const boundWorkspace = sessionId ? await resolveRecordedSessionCwd(connCtx, sessionId) : null;
    if (sessionId && !boundWorkspace) {
      return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
    }
    // Legacy dirs may have `workspace_root: null`; resolveControlWorkspace then pins the dir.
    const resolved = resolveControlWorkspace({
      workspace: boundWorkspace,
      trajectoryId: trajId,
      action,
    });
    if (!resolved.ok) {
      if (action === 'trajectory:jobs' && hasTrajectoryById(trajId)) {
        return ctlHttpJson({ ok: true, workspace: '', jobs: [], session_titles: {} }, 200);
      }
      return ctlHttpJson({ ok: false, error: resolved.error }, 404);
    }
    if (
      boundWorkspace &&
      resolved.workspace &&
      (action === 'fork' || isSteerAction(action) || payload.recoveryRevision) &&
      !isInSameRepoFamily(boundWorkspace, repoRoot(boundWorkspace), repoRoot(resolved.workspace))
    ) {
      return ctlHttpJson(
        { ok: false, error: 'trajectoryId does not belong to the workspace repo family.' },
        400
      );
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
    const workspaceRaw = typeof payload.workspace === 'string' ? payload.workspace.trim() : '';
    if (workspaceRaw && action === 'send') {
      const explicitWorkspace = normalizeAbsoluteCwd(workspaceRaw);
      if (!explicitWorkspace) {
        return ctlHttpJson({ ok: false, error: 'Enter an absolute workspace path.' }, 400);
      }
      const res = await runCtlAction(explicitWorkspace, null, payload, liveTitles, null, connCtx);
      pushControlChange(sseHub, explicitWorkspace, action, res);
      return ctlHttpJson(res.body, res.status);
    }
    return handleSessionlessCtl(connCtx, sseHub, action, payload, liveTitles);
  }
  const cwd = await resolveRecordedSessionCwd(connCtx, sessionId);
  if (!cwd) {
    return ctlHttpJson({ ok: false, error: 'Unknown or unresolvable DSH session.' }, 404);
  }
  const workspaceRaw = typeof payload.workspace === 'string' ? payload.workspace.trim() : '';
  if (action === 'send' && workspaceRaw) {
    const explicitWorkspace = normalizeAbsoluteCwd(workspaceRaw);
    if (!explicitWorkspace) {
      return ctlHttpJson({ ok: false, error: 'Enter an absolute workspace path.' }, 400);
    }
    const res = await runCtlAction(
      explicitWorkspace,
      sessionId,
      payload,
      liveTitles,
      null,
      connCtx
    );
    pushControlChange(sseHub, explicitWorkspace, action, res);
    return ctlHttpJson(res.body, res.status);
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
  if (WORKSPACE_WRITE_ACTIONS.has(action) || isSteerAction(action)) {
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

async function handleBraidEventsFetch(connCtx, sseHub, req) {
  const url = new URL(req.url || '/api/braid/events', 'http://127.0.0.1');
  const clientId = String(url.searchParams.get('clientId') || '').trim() || null;
  const resolved = await resolveEventsStreamWorkspace(connCtx, url);
  if (!resolved.ok) return ctlHttpJson({ ok: false, error: resolved.error }, resolved.status);
  return sseHub.createWebStreamResponse({
    workspace: resolved.workspace,
    clientId,
    signal: req.signal,
  });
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
