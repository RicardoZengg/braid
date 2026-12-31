import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { rpcSync } from './mcp.mjs';
import { nativeBraidBin } from './paths.mjs';
import { startSidecarServer } from './sidecar.mjs';
import { repoRoot, workspaceTrajectoryDir } from './state.mjs';

const APP_CAPABILITIES = { extensions: { 'io.modelcontextprotocol/ui': {} } };
const APP_CLIENT = { name: 'codex-mcp-client', version: '2.0.0' };

function boardRpc(args, { sessionId = null, env = process.env, cwd } = {}) {
  const params = { name: 'braid_board', arguments: args };
  if (sessionId) params._meta = { threadId: sessionId };
  return rpcSync('tools/call', params, {
    capabilities: APP_CAPABILITIES,
    clientInfo: APP_CLIENT,
    env,
    cwd,
  });
}

function resolveWorkspace(input) {
  let candidate = typeof input === 'string' ? input.trim() : '';
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = decodeURIComponent(candidate.replace(/^file:\/\//iu, ''));
    }
  }
  if (!candidate) return repoRoot(process.cwd());
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      candidate = path.dirname(candidate);
    }
  } catch {}
  return repoRoot(candidate);
}

function trajectoryIdFor(workspace, options = {}) {
  if (options.trajectoryDir) return path.basename(options.trajectoryDir);
  if (options.trajectoryId) return options.trajectoryId;
  const dir = workspaceTrajectoryDir(workspace);
  return fs.existsSync(dir) ? path.basename(dir) : null;
}

function boardPayload(workspace, options = {}) {
  const payload = { ...options, workspace };
  delete payload.trajectoryDir;
  delete payload.jobFilter;
  delete payload.ifNoneMatch;
  delete payload.staleBusyThresholdMs;
  delete payload.probe;
  delete payload.currentHost;
  delete payload.liveTitles;
  const trajectoryId = trajectoryIdFor(workspace, options);
  if (trajectoryId) payload.trajectoryId = trajectoryId;
  if (options.callerSessionId) {
    payload.sessionId = options.callerSessionId;
    delete payload.callerSessionId;
  }
  return payload;
}

export function listWorkspaceBoard(workspaceInput, options = {}) {
  const workspace = resolveWorkspace(workspaceInput);
  const result = boardRpc(
    {
      surface: 'global',
      action: 'list',
      payload: boardPayload(workspace, options),
    },
    { sessionId: options.callerSessionId || null, env: options.env || process.env }
  );
  if (result.isError) {
    const error = new Error(result.content?.[0]?.text || 'braid_board list failed');
    error.status = result._meta?.status;
    error.code = result._meta?.code;
    throw error;
  }
  return { workspace, ...result.structuredContent };
}

export function readBoardJobDetail(workspaceInput, jobId, options = {}) {
  const workspace = resolveWorkspace(workspaceInput);
  const trajectoryId = trajectoryIdFor(workspace, options);
  if (!trajectoryId) {
    return {
      ok: false,
      workspace,
      job_id: jobId,
      error: `No job "${jobId}" recorded in this workspace.`,
    };
  }
  const payload = boardPayload(workspace, options);
  payload.id = jobId;
  const result = boardRpc(
    { surface: 'global', action: 'detail', payload },
    {
      sessionId: options.sessionId || options.callerSessionId || null,
      env: options.env || process.env,
    }
  );
  if (result.isError) {
    const message = result.content?.[0]?.text || '';
    if (
      /trajectoryId|trajectory/iu.test(message) &&
      !fs.existsSync(workspaceTrajectoryDir(workspace))
    ) {
      return {
        ok: false,
        workspace,
        job_id: jobId,
        error: `No job "${jobId}" recorded in this workspace.`,
      };
    }
    return {
      ok: false,
      workspace,
      job_id: jobId,
      error: message || 'braid_board detail failed',
    };
  }
  return result.structuredContent;
}

export async function boardAction(args, sessionId = null, options = {}) {
  const result = boardRpc(args, { sessionId, env: options.env || process.env });
  if (result.isError) {
    const error = new Error(result.content?.[0]?.text || 'braid_board failed');
    error.status = result._meta?.status;
    error.code = result._meta?.code;
    throw error;
  }
  return result.structuredContent;
}

export async function cancelBoardJob(workspaceInput, jobId, options = {}) {
  const workspace = resolveWorkspace(workspaceInput);
  if (!jobId) return { ok: false, job_id: null, status: null, message: 'Job ID is required.' };
  const env = { ...process.env, BRAID_NO_UPDATE_CHECK: '1', ...(options.env || {}) };
  const run = (args) =>
    spawnSync(nativeBraidBin(), args, {
      cwd: workspace,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    });
  const cancel = run(['cancel', String(jobId)]);
  const status = run(['status', String(jobId), '--json']);
  let job = null;
  try {
    job = JSON.parse(status.stdout);
  } catch {}
  if (!job) {
    return {
      ok: false,
      job_id: String(jobId),
      status: null,
      message: (status.stderr || cancel.stderr || 'Job not found.').trim(),
    };
  }
  const finalStatus = job.status;
  const ok = finalStatus !== 'running' && finalStatus !== 'queued';
  return {
    ok,
    job_id: String(jobId),
    status: finalStatus,
    message: (ok ? cancel.stdout || cancel.stderr : cancel.stderr || cancel.stdout || '').trim(),
  };
}

// Run one control action through the native sidecar, returning the HTTP-shaped
// `{ status, ok, body }` result the legacy control tests expect.
export async function executeControlAction(options = {}) {
  const { action, payload = {}, workspace, trajectoryDir, ...extra } = options;
  const server = await startSidecarServer({ port: 0 });
  try {
    const body = { ...payload, action };
    if (workspace) body.workspace = workspace;
    if (trajectoryDir) body.trajectoryId = path.basename(trajectoryDir);
    if (extra.sessionId && !body.sessionId) body.sessionId = extra.sessionId;
    if (extra.trajectoryId && !body.trajectoryId) body.trajectoryId = extra.trajectoryId;
    const res = await fetch(`${server.url}/api/ctl`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, ok: res.ok && json.ok !== false, body: json };
  } finally {
    await server.close();
  }
}

export async function sidecarJson(server, reqPath, { method = 'GET', body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${server.url}${reqPath}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, ok: res.ok, headers: res.headers, text, json };
}
