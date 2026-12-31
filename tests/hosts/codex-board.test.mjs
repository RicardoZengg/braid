import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { checkCodexViews, openMcpSession, readAppResource } from '../helpers/mcp.mjs';
import { boardAction } from '../helpers/native.mjs';
import { updateState, workspaceStateDir, workspaceTrajectoryDir } from '../helpers/state.mjs';
import {
  collectText,
  createFakeDom,
  flushMicrotasks,
  withFakeBoardEnv,
} from '../helpers/fake-dom.mjs';
import { recoveryTarget, withTempWorkspace } from '../helpers/sidebar.mjs';

const RELEASES_PAGE_URL = 'https://github.com/RicardoZengg/braid/releases';

function sha256hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function digest(value) {
  return sha256hex(JSON.stringify(value));
}

async function withIsolatedBraidHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-isolated-home-'));
  const prevHome = process.env.BRAID_HOME;
  const prevCfg = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  try {
    return await fn(home);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevCfg;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function withIsolatedTempWorkspace(fn) {
  return withTempWorkspace(async ({ repo, home }) => {
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repo, home });
    } finally {
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
    }
  });
}

function readSessionNotesFile(trajectoryDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(trajectoryDir, 'session-notes.json'), 'utf8'));
  } catch {
    return {};
  }
}

function createManagedWorktreeForTest(repo, home, name) {
  const canonical = fs.realpathSync.native(repo);
  const slug =
    path
      .basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'workspace';
  const digest = sha256hex(canonical).slice(0, 10);
  const bucket = path.join(home, 'worktrees', `${slug}-${digest}`);
  const wtPath = path.join(bucket, name);
  fs.mkdirSync(bucket, { recursive: true });
  const added = spawnSync('git', ['worktree', 'add', '-b', `braid/${name}`, wtPath, 'HEAD'], {
    cwd: canonical,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(added.status, 0, added.stderr || added.stdout);
  return { name, path: wtPath, branch: `braid/${name}` };
}

test('Codex board isolates threads, restores workspace and follows archive', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-ui-'));
  const workspace = path.join(tmp, 'work');
  const workspaceB = path.join(tmp, 'work-b');
  fs.mkdirSync(workspace);
  fs.mkdirSync(workspaceB);
  spawnSync('git', ['init', '-q'], { cwd: workspace });
  spawnSync('git', ['init', '-q'], { cwd: workspaceB });
  const cfg = path.join(tmp, 'cfg');
  const { rpc, close } = openMcpSession({
    ...process.env,
    BRAID_CONFIG_DIR: cfg,
    BRAID_HOME: cfg,
    BRAID_CALLER_HOST: '',
    BRAID_CALLER_SESSION_ID: '',
    ...Object.fromEntries(
      Object.entries(FAKE_FILES).map(([target, bin]) => [target.toUpperCase() + '_BIN', bin])
    ),
  });
  const call = async (name, args, meta) => {
    const message = await rpc('tools/call', { name, arguments: args, _meta: meta });
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  };
  const board = async (sessionId, action, params = {}, meta = { threadId: sessionId }) => {
    const surface = sessionId === 'global' ? 'global' : 'thread';
    const result = await call(
      'braid_board',
      { surface, action, payload: { sessionId, workspace, ...params } },
      meta
    );
    return result.structuredContent || result;
  };
  const wait = async (id) => {
    const result = await call('braid_wait', { cwd: workspace, id, timeout: '30s' });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.content[0].text;
  };
  try {
    await checkCodexViews(rpc);
    assert.equal((await board(null, 'context')).identified, false);
    await checkSettings(board);
    const a = await board('alpha', 'send', { to: 'codex', prompt: 'alpha only', readonly: true });
    assert.ok(a.job_id, JSON.stringify(a));
    assert.match(await wait(a.job_id), /codex_model=custom-default .*sandbox=read-only .*low/u);
    const sent = await call(
      'braid_send',
      { cwd: workspace, to: 'codex', readonly: true, prompt: 'beta only' },
      { threadId: 'beta' }
    );
    const b = JSON.parse(sent.content[0].text);
    await wait(b.job_id);
    const context = await board('alpha', 'context');
    assert.equal(fs.realpathSync.native(context.workspace), fs.realpathSync.native(workspace));
    const freshCtx = await board('fresh-thread', 'context');
    assert.equal(freshCtx.identified, true);
    assert.equal(freshCtx.workspace, null);
    assert.equal(freshCtx.roots.length, 1);
    assert.equal(fs.realpathSync.native(freshCtx.roots[0]), fs.realpathSync.native(workspace));
    const own = await board('alpha', 'list');
    assert.deepEqual(
      own.jobs.map((j) => j.id),
      [a.job_id]
    );
    assert.equal(own.jobs[0].caller_match, true);
    assert.equal(JSON.stringify(own).includes('beta only'), false);
    assert.deepEqual(
      (await board('beta', 'list')).jobs.map((j) => j.id),
      [b.job_id]
    );
    assert.equal((await board('alpha', 'detail', { id: b.job_id })).ok, false);
    assert.equal(
      (await board('alpha', 'continue', { id: b.job_id, prompt: 'wrong' })).isError,
      true
    );
    assert.equal((await board('beta', 'list', { sessionId: 'alpha' })).isError, true);
    const followup = { id: a.job_id, prompt: 'next' };
    assert.equal((await board('alpha', 'continue', followup)).reason, 'stale_snapshot');
    const next = await board('alpha', 'continue', { ...followup, ...recoveryTarget(own.jobs[0]) });
    assert.ok(next.job_id, JSON.stringify(next));
    await wait(next.job_id);
    assert.equal((await board('alpha', 'list')).jobs.length, 2);
    const trajectoryId = own.trajectory_id;
    assert.equal((await board('global', 'list', { trajectoryId })).jobs.length, 3);
    assert.equal(
      (await board('global', 'detail', { trajectoryId, id: a.job_id })).prompt,
      'alpha only'
    );
    assert.equal((await board('global', 'archive', { trajectoryId, ids: [a.job_id] })).ok, true);
    await checkCodexDeletion(board, trajectoryId, a.job_id, b.job_id, next.job_id);
    await checkOverrides(board, wait, workspace);
    await checkMultiWorkspaceSameSession(board, call, workspace, workspaceB);
    await checkCallerMetaCompatibility(board, call, wait, workspace);
    await checkAgyEffort(board, wait);
    const htmlMessage = await rpc('resources/read', { uri: 'ui://braid/thread' });
    const html = htmlMessage.result.contents[0].text;
    assert.match(html, /:root\[data-braid-theme='dark'\] body/u);
  } finally {
    await close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function checkCodexDeletion(board, trajectoryId, ownJobId, otherJobId, nextJobId) {
  assert.equal((await board('alpha', 'delete', { ids: [otherJobId] })).isError, true);
  assert.equal((await board('alpha', 'list')).jobs.length, 0);
  assert.equal((await board('beta', 'list')).jobs.length, 1);
  assert.equal(
    (
      await board('global', 'archive', {
        trajectoryId,
        ids: [ownJobId, 'removed'],
        archived: false,
      })
    ).not_found[0],
    'removed'
  );
  const deleted = await board('alpha', 'delete', {
    ids: [ownJobId, 'removed'],
    includeThread: true,
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.deepEqual(deleted.not_found, ['removed']);
  assert.deepEqual(deleted.deleted.sort(), [ownJobId, nextJobId].sort());
  assert.equal((await board('alpha', 'list')).jobs.length, 0);
  assert.deepEqual(
    (await board('beta', 'list')).jobs.map((job) => job.id),
    [otherJobId]
  );
  const deletedOther = await board('global', 'delete', {
    trajectoryId,
    ids: [otherJobId],
  });
  assert.equal(deletedOther.ok, true, JSON.stringify(deletedOther));
  assert.deepEqual(deletedOther.deleted, [otherJobId]);
}

async function checkAgyEffort(board, wait) {
  const target = 'agy';
  for (const [key, value] of Object.entries({ model: 'gemini-4-neon', effort: 'high' })) {
    const saved = await board('global', 'config', { target, key, value });
    assert.equal(saved.ok, true);
    if (key === 'effort') assert.equal(saved.effective.agy.send.effort, 'high');
  }
  const reopened = await board('global', 'models', { target, fast: true });
  assert.equal(reopened.effective.agy.send.model, 'gemini-4-neon-high');
  const send = async (options, expectedModel, expectedEffort) => {
    const job = await board('alpha', 'send', {
      to: target,
      prompt: 'verify',
      readonly: true,
      ...options,
    });
    assert.ok(job.job_id, JSON.stringify(job));
    const output = await wait(job.job_id);
    assert.equal(job.model, expectedModel);
    assert.equal(job.effort, expectedEffort);
    assert.ok(output.includes('agy_model=' + expectedModel + ' '), output);
  };
  await send({ model: 'neon', effort: 'xhigh' }, 'gemini-4-neon-xhigh', 'xhigh');
  await send({}, 'gemini-4-neon-high', 'high');
  await send({ model: 'carbon', effort: 'inherit' }, 'gemini-4-carbon-medium', 'medium');
}

async function checkSettings(board) {
  const invalid = { ui: { theme: 'unknown' } };
  assert.equal((await board('global', 'settings:patch', { patch: invalid })).ok, false);
  const patch = {
    permissions: 'restricted',
    ui: { theme: 'dark' },
    agents: { grok: { enabled: false } },
  };
  assert.equal((await board('global', 'settings:patch', { patch })).ok, true);
  const settings = await board('global', 'settings:get', { includeTargets: true });
  assert.equal(settings.config.ui.theme, 'dark');
  assert.ok(settings.update, 'settings:get carries the cached update snapshot');
  assert.equal(settings.update.releases_url, RELEASES_PAGE_URL);
  assert.equal((await board('global', 'list')).ui.theme, 'dark');
  assert.equal(settings.enabled_agents.grok, false);
  assert.ok(settings.targets.codex.installed);
  const target = 'codex';
  for (const [key, value] of Object.entries({ model: 'custom-default', effort: 'low' })) {
    assert.equal((await board('global', 'config', { target, key, value })).ok, true);
  }
  const models = await board('global', 'models', { target, refresh: true });
  assert.ok(models.targets.codex);
  assert.equal(models.effective.codex.send.modelSource, 'global');
  assert.equal(models.effective.codex.send.model, 'custom-default');
  assert.equal((await board('alpha', 'doctor')).ok, true);
  assert.equal((await board('beta', 'settings:get', { sessionId: 'alpha' })).isError, true);
}

async function checkOverrides(board, wait, workspace) {
  const payload = { to: 'codex', prompt: 'test', readonly: true };
  const override = await board('alpha', 'send', {
    ...payload,
    model: 'custom-once',
    effort: 'high',
  });
  assert.match(await wait(override.job_id), /codex_model=custom-once .*sandbox=read-only .*high/u);
  const next = await board('alpha', 'send', payload);
  assert.match(await wait(next.job_id), /codex_model=custom-default .*sandbox=read-only .*low/u);
  const defaults = { codex: { sendModel: 'legacy', sendEffort: 'medium' } };
  fs.writeFileSync(path.join(workspace, 'braid.config.json'), JSON.stringify({ defaults }));
  const models = await board('alpha', 'models', { target: 'codex', fast: true });
  assert.equal(models.effective.codex.send.modelSource, 'workspace');
  assert.equal(models.effective.codex.send.model, 'legacy');
  assert.equal(models.effective.codex.send.effort, 'medium');
  assert.equal((await board('alpha', 'send', { ...payload, model: {} })).isError, true);
}

async function checkMultiWorkspaceSameSession(board, call, workA, workB) {
  const sentB = await board('alpha', 'send', {
    workspace: workB,
    to: 'codex',
    prompt: 'alpha in workB',
    readonly: true,
  });
  assert.ok(sentB.job_id, JSON.stringify(sentB));
  const waitedB = await call('braid_wait', { cwd: workB, id: sentB.job_id, timeout: '30s' });
  assert.equal(waitedB.isError, false, JSON.stringify(waitedB.content));

  // Same parent session active in two workspaces must require explicit disambiguation.
  const ctx = await board('alpha', 'context');
  assert.equal(ctx.identified, true);
  assert.equal(ctx.workspace, null);
  assert.equal(ctx.roots.length, 2);

  const listA = await board('alpha', 'list', { workspace: workA });
  const listB = await board('alpha', 'list', { workspace: workB });
  assert.equal(
    listA.jobs.some((j) => j.id === sentB.job_id),
    false
  );
  assert.deepEqual(
    listB.jobs.map((j) => j.id),
    [sentB.job_id]
  );
  assert.equal((await board('alpha', 'detail', { workspace: workA, id: sentB.job_id })).ok, false);
  assert.equal((await board('alpha', 'detail', { workspace: workB, id: sentB.job_id })).ok, true);
}

async function checkCallerMetaCompatibility(board, call, wait, workspace) {
  // 宿主没有提供有效标识时，忽略面板传入的 payload.sessionId。
  for (const meta of [
    undefined,
    {},
    { threadId: '' },
    { threadId: '   ' },
    { threadId: 123 },
    { threadId: 'x'.repeat(257) },
    { threadId: 'bad\0id' },
  ]) {
    const args = { surface: 'thread', action: 'context', payload: { sessionId: 'spoofed' } };
    const result = await call('braid_board', args, meta);
    assert.equal(result.structuredContent.identified, false);
  }

  // 旧字段派发的任务仍归入对应会话。
  const legacyMeta = { 'openai/session': 'legacy-thread' };
  const legacySent = await call(
    'braid_send',
    { cwd: workspace, to: 'codex', readonly: true, prompt: 'legacy only' },
    legacyMeta
  );
  const legacyJob = JSON.parse(legacySent.content[0].text);
  await wait(legacyJob.job_id);
  const legacyCtx = await board('legacy-thread', 'context', {}, legacyMeta);
  assert.equal(legacyCtx.identified, true);
  assert.equal(legacyCtx.sessionId, 'legacy-thread');
  const legacyList = await board('legacy-thread', 'list', {}, legacyMeta);
  assert.deepEqual(
    legacyList.jobs.map((j) => j.id),
    [legacyJob.job_id]
  );

  const bothMeta = { threadId: '  preferred-thread  ', ...legacyMeta };
  const bothCtx = await board('preferred-thread', 'context', {}, bothMeta);
  assert.equal(bothCtx.identified, true);
  assert.equal(bothCtx.sessionId, 'preferred-thread');

  const fallbackCtx = await board(
    'legacy-thread',
    'context',
    {},
    { threadId: '   ', 'openai/session': 'legacy-thread' }
  );
  assert.equal(fallbackCtx.identified, true);
  assert.equal(fallbackCtx.sessionId, 'legacy-thread');

  // 调用方参数不能覆盖 Codex Apps 的权威会话：_meta 始终优先。
  const authoritativeMeta = { 'openai/session': 'authoritative-thread' };
  const spoofedSend = await call(
    'braid_send',
    {
      cwd: workspace,
      to: 'codex',
      readonly: true,
      prompt: 'spoof must stay in the authoritative thread',
      caller_session: 'spoofed-session',
      caller_title: 'Spoofed title',
    },
    authoritativeMeta
  );
  const spoofedJob = JSON.parse(spoofedSend.content[0].text);
  await wait(spoofedJob.job_id);
  const authoritativeList = await board('authoritative-thread', 'list');
  const authoritativeJob = authoritativeList.jobs.find((job) => job.id === spoofedJob.job_id);
  assert.ok(authoritativeJob, 'spoofed send must land in the authoritative thread');
  assert.equal(authoritativeJob.caller_session_id, 'authoritative-thread');
  assert.notEqual(authoritativeJob.caller_session_id, 'spoofed-session');
  assert.notEqual(authoritativeJob.caller_session_title, 'Spoofed title');
  const spoofedList = await board('spoofed-session', 'list');
  assert.equal(
    spoofedList.jobs.some((job) => job.id === spoofedJob.job_id),
    false,
    'caller_session must not reassign the job'
  );

  const spoofedContinue = await call(
    'braid_continue',
    {
      cwd: workspace,
      id: spoofedJob.job_id,
      prompt: 'spoofed continue',
      caller_session: 'spoofed-session',
      caller_title: 'Spoofed title',
    },
    authoritativeMeta
  );
  const spoofedContinuedJob = JSON.parse(spoofedContinue.content[0].text);
  await wait(spoofedContinuedJob.job_id);
  const continuedList = await board('authoritative-thread', 'list');
  const continuedJob = continuedList.jobs.find((job) => job.id === spoofedContinuedJob.job_id);
  assert.ok(continuedJob, 'spoofed continue must land in the authoritative thread');
  assert.equal(continuedJob.caller_session_id, 'authoritative-thread');
  assert.notEqual(continuedJob.caller_session_title, 'Spoofed title');
}

test('Codex shows the only populated workspace when the global entry opened empty', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const workbench = BraidBoard.mountWorkbench(container, {
      host: 'codex',
      fetchBoard: async () => ({ jobs: [] }),
      listTrajectories: async () => ({
        ok: true,
        trajectories: [{ id: 'traj-braid', workspace_root: '/repo/braid', total: 1 }],
      }),
      fetchTrajectoryJobs: async () => ({
        ok: true,
        jobs: [{ id: 'first', status: 'done', target: 'agy' }],
      }),
    });
    await flushMicrotasks();
    assert.match(collectText(container.querySelector('.braid-wb-tree-ws')), /braid/u);
    workbench.destroy();
  });
});

function createCodexThreadHarness({ savedWorkspace = null, context, onList }) {
  const html = readAppResource('ui://braid/thread').contents[0].text;
  const scriptMatch = /<script>([\s\S]*)<\/script>/u.exec(html);
  assert.ok(scriptMatch, 'expected inline script in codex thread html');
  const marker = '// MCP Apps 的 iframe 脚本';
  const viewSource = scriptMatch[1].slice(scriptMatch[1].indexOf(marker));

  const { doc, container: boardEl } = createFakeDom();
  const noticeEl = doc.createElement('div');
  const docEl = { dataset: {} };
  doc.documentElement = docEl;
  doc.body.dataset.surface = 'thread';
  doc.getElementById = (id) => (id === 'board' ? boardEl : id === 'notice' ? noticeEl : null);

  const storage = new Map();
  if (savedWorkspace !== null && context?.sessionId) {
    storage.set('braid-workspace:' + context.sessionId, savedWorkspace);
  }
  const listeners = new Map();
  const calls = [];
  const mounted = [];
  const parentWin = {
    postMessage(msg) {
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() => {
          listeners.get('message')?.({
            source: parentWin,
            data: { jsonrpc: '2.0', id: msg.id, result: { hostContext: { theme: 'light' } } },
          });
        });
        return;
      }
      if (msg.method !== 'tools/call') return;
      const { action, payload } = msg.params.arguments;
      calls.push({ action, payload });
      const respond = (result) =>
        listeners.get('message')?.({
          source: parentWin,
          data: { jsonrpc: '2.0', id: msg.id, result },
        });
      Promise.resolve()
        .then(() => (action === 'context' ? context : onList(payload)))
        .then(
          (structuredContent) => respond({ isError: false, structuredContent }),
          (err) => respond({ isError: true, content: [{ type: 'text', text: err.message }] })
        );
    },
  };
  const fakeWindow = {
    parent: parentWin,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
  };
  const ctx = vm.createContext({
    window: fakeWindow,
    navigator: { language: 'zh-CN' },
    document: doc,
    BraidBoard: {
      mount(el, adapter) {
        mounted.push({ el, adapter, initial: adapter.getInitialState() });
        return { destroy() {} };
      },
      mountWorkbench: () => ({ destroy() {} }),
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(viewSource, ctx);
  return {
    boardEl,
    docEl,
    storage,
    calls,
    mounted,
    sendHostContext(params) {
      listeners.get('message')?.({
        source: parentWin,
        data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params },
      });
    },
    teardown() {
      listeners.get('message')?.({
        source: parentWin,
        data: { jsonrpc: '2.0', id: 999, method: 'ui/resource-teardown' },
      });
    },
  };
}

test('Codex thread auto-enters when only one workspace root candidate exists', async () => {
  await withIsolatedBraidHome(async () => {
    const harness = createCodexThreadHarness({
      context: {
        identified: true,
        sessionId: 'thr-single',
        sessionTitle: '唯一工作区会话',
        workspace: null,
        roots: ['/repo/only'],
      },
      onList: async ({ workspace }) => ({
        ok: true,
        workspace,
        jobs: [{ id: 'j1', status: 'done' }],
        enabled_agents: { codex: true },
      }),
    });
    try {
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(harness.mounted.length, 1);
      assert.equal(harness.mounted[0].initial.workspaceLabel, '/repo/only');
      assert.equal(harness.boardEl.querySelector('.braid-codex-card'), null);
      assert.equal(harness.storage.get('braid-workspace:thr-single'), '/repo/only');

      // First mount fetch reuses the validation response instead of firing a duplicate list.
      const listCallsBefore = harness.calls.filter((c) => c.action === 'list').length;
      assert.equal(listCallsBefore, 1);
      const firstBoard = await harness.mounted[0].adapter.fetchBoard();
      assert.equal(firstBoard.enabled_agents.codex, true);
      assert.equal(harness.calls.filter((c) => c.action === 'list').length, 1);
    } finally {
      harness.teardown();
    }
  });
});

test('Codex thread restores saved workspace after validating with braid_board list', async () => {
  await withIsolatedBraidHome(async () => {
    const harness = createCodexThreadHarness({
      savedWorkspace: '/repo/b',
      context: {
        identified: true,
        sessionId: 'thr-saved',
        workspace: null,
        roots: ['/repo/a', '/repo/b'],
      },
      onList: async ({ workspace }) => ({
        ok: true,
        workspace: workspace === '/repo/b' ? '/real/repo/b' : workspace,
        jobs: [],
      }),
    });
    try {
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(harness.mounted.length, 1);
      assert.equal(harness.mounted[0].initial.workspaceLabel, '/real/repo/b');
      assert.equal(harness.storage.get('braid-workspace:thr-saved'), '/real/repo/b');
      assert.equal(harness.boardEl.querySelector('.braid-codex-card'), null);
      assert.deepEqual(
        harness.calls.filter((c) => c.action === 'list').map((c) => c.payload.workspace),
        ['/repo/b']
      );
    } finally {
      harness.teardown();
    }
  });
});

test('Codex thread falls back when restore fails and blocks duplicate submits', async () => {
  await withIsolatedBraidHome(async () => {
    let resolvePick;
    const harness = createCodexThreadHarness({
      savedWorkspace: '/repo/gone',
      context: {
        identified: true,
        sessionId: 'thr-fallback',
        sessionTitle: '调试主会话',
        workspace: null,
        roots: ['/repo/a', '/repo/b'],
      },
      onList: ({ workspace }) => {
        if (workspace === '/repo/gone')
          return Promise.reject(new Error('Directory does not exist'));
        return new Promise((resolve) => {
          resolvePick = () => resolve({ ok: true, workspace, jobs: [] });
        });
      },
    });
    try {
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(harness.mounted.length, 0);
      const card = harness.boardEl.querySelector('.braid-codex-card');
      assert.ok(card, 'expected compact fallback workspace card');
      assert.match(collectText(card.querySelector('.braid-codex-session')), /调试主会话/u);
      const input = card.querySelector('.braid-codex-input');
      const submit = card.querySelector('.braid-codex-submit');
      const status = card.querySelector('.braid-codex-status');
      assert.equal(input.value, '/repo/gone', 'failed saved path stays in the input');
      assert.equal(status.dataset.tone, 'error');
      assert.match(status.textContent, /Directory does not exist/u);
      assert.match(submit.textContent, /重试/u);

      // Theme changes from Codex host keep working on the fallback screen.
      harness.sendHostContext({ theme: 'dark' });
      assert.equal(harness.docEl.dataset.braidTheme, 'dark');
      harness.sendHostContext({ theme: 'light' });
      assert.equal(harness.docEl.dataset.braidTheme, 'light');

      // Selecting a candidate disables controls and blocks duplicate submits while in flight.
      const rootButtons = card.querySelectorAll('.braid-codex-root-btn');
      assert.equal(rootButtons.length, 2);
      rootButtons[0].click();
      rootButtons[1].click();
      card.querySelector('.braid-codex-form').emit('submit', { preventDefault() {} });
      assert.equal(submit.disabled, true);
      assert.equal(input.disabled, true);
      assert.equal(harness.calls.filter((c) => c.action === 'list').length, 2);

      await flushMicrotasks();
      resolvePick();
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(harness.mounted.length, 1);
      assert.equal(harness.mounted[0].initial.workspaceLabel, '/repo/a');
      assert.equal(harness.storage.get('braid-workspace:thr-fallback'), '/repo/a');
    } finally {
      harness.teardown();
    }
  });
});

test('Codex board routes worktree inventory and strict cleanup without checkTargets', async () => {
  await withIsolatedTempWorkspace(async ({ repo, home }) => {
    spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo });
    spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
    spawnSync('git', ['add', 'README.md'], { cwd: repo });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const wt = createManagedWorktreeForTest(repo, home, 'codex-wt');
    const stateDir = workspaceStateDir(repo);
    fs.writeFileSync(
      path.join(stateDir, 'state.json'),
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          {
            id: 'codex-worktree-running',
            target: 'codex',
            status: 'running',
            cwd: repo,
            pid: process.pid,
            started_at: new Date().toISOString(),
            worktree_path: wt.path,
            worktree_name: wt.name,
          },
        ],
      })
    );
    const trajectoryId = path.basename(stateDir);

    const globalList = await boardAction(
      { surface: 'global', action: 'worktree:list', payload: { allWorkspaces: true } },
      null
    );
    assert.equal(globalList.ok, true);
    const globalItem = globalList.worktrees.find((item) => item.name === 'codex-wt');
    assert.ok(globalItem, 'global allWorkspaces inventory includes the managed worktree');
    assert.equal(globalItem.job_count, 1);
    assert.equal(globalItem.running_count, 1);
    assert.equal(globalItem.trajectory_id, trajectoryId);
    assert.equal(globalItem.merge_cmd, 'git merge --no-ff braid/codex-wt');

    const threadPayload = { sessionId: 'thread-codex-wt', workspace: repo };
    const threadList = await boardAction(
      { surface: 'thread', action: 'worktree:list', payload: threadPayload },
      'thread-codex-wt'
    );
    assert.equal(threadList.ok, true);
    assert.equal(threadList.worktrees[0].name, 'codex-wt');

    await assert.rejects(
      boardAction(
        { surface: 'global', action: 'worktree:cleanup', payload: { name: wt.name, force: true } },
        null
      ),
      /Choose a workspace/u
    );
    await assert.rejects(
      boardAction(
        {
          surface: 'global',
          action: 'worktree:cleanup',
          payload: { trajectoryId: 'missing-trajectory', name: wt.name, force: true },
        },
        null
      ),
      /Unknown or invalid trajectoryId/u
    );

    for (const listed of [
      await boardAction(
        {
          surface: 'global',
          action: 'worktree:cleanup',
          payload: { trajectoryId, name: wt.name, force: true },
        },
        null
      ),
      await boardAction(
        {
          surface: 'thread',
          action: 'worktree:cleanup',
          payload: { ...threadPayload, name: wt.name, force: true },
        },
        'thread-codex-wt'
      ),
    ]) {
      assert.equal(listed.ok, false);
      assert.deepEqual(listed.active_jobs, ['codex-worktree-running']);
      assert.ok(fs.existsSync(wt.path), 'running worktree survives force cleanup');
    }
  });
});

test('Codex board routes handoff summary and scoped session notes', async () => {
  await withIsolatedTempWorkspace(async ({ repo }) => {
    const stateDir = workspaceStateDir(repo);
    fs.writeFileSync(
      path.join(stateDir, 'state.json'),
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          {
            id: 'codex-note-1',
            target: 'codex',
            status: 'done',
            cwd: repo,
            caller_host: 'cli',
            started_at: '2026-12-01T00:00:00Z',
            prompt_preview: 'Ship the session note marker',
            verification: { ok: true, command: 'npm test', exit_code: 0 },
          },
        ],
      })
    );
    const trajectoryId = path.basename(stateDir);

    const summary = await boardAction(
      {
        surface: 'global',
        action: 'handoff-summary',
        payload: { trajectoryId, id: 'codex-note-1' },
      },
      null
    );
    assert.equal(summary.ok, true);
    assert.equal(summary.job_id, 'codex-note-1');
    assert.match(summary.summary, /Verification: PASS/u);
    assert.match(summary.summary, /braid continue --id codex-note-1/u);
    assert.ok(summary.bytes <= 2048);

    const saved = await boardAction(
      {
        surface: 'global',
        action: 'session:note',
        payload: { trajectoryId, sessionKey: '__cli__', note: 'Global note' },
      },
      null
    );
    assert.deepEqual(saved, { ok: true, session_key: '__cli__', note: 'Global note' });
    assert.equal(readSessionNotesFile(workspaceTrajectoryDir(repo)).__cli__, 'Global note');

    const threadSaved = await boardAction(
      {
        surface: 'thread',
        action: 'session:note',
        payload: {
          sessionId: 'thread-codex-note',
          workspace: repo,
          sessionKey: 'agy:sess-thread',
          note: 'Thread note',
        },
      },
      'thread-codex-note'
    );
    assert.deepEqual(threadSaved, {
      ok: true,
      session_key: 'agy:sess-thread',
      note: 'Thread note',
    });
    assert.equal(
      readSessionNotesFile(workspaceTrajectoryDir(repo))['agy:sess-thread'],
      'Thread note'
    );

    await assert.rejects(
      boardAction(
        {
          surface: 'global',
          action: 'session:note',
          payload: { trajectoryId: 'missing-trajectory', sessionKey: '__cli__', note: 'x' },
        },
        null
      ),
      /Unknown or invalid trajectoryId/u
    );
  });
});

test('P7: steer:receipt stays readable in Codex thread after workspace deletion', async () => {
  await withIsolatedTempWorkspace(async ({ repo }) => {
    const prevCodexBin = process.env.CODEX_BIN;
    process.env.CODEX_BIN = FAKE_FILES.codex;
    const deletedDir = path.join(path.dirname(repo), `codex-deleted-${Date.now()}`);
    try {
      fs.mkdirSync(deletedDir, { recursive: true });
      const trajDir = workspaceTrajectoryDir(deletedDir);
      const trajectoryId = path.basename(trajDir);
      const now = new Date().toISOString();
      const specFile = path.join(trajDir, 'jobs', 'codex-del-1.spec.json');
      fs.mkdirSync(path.dirname(specFile), { recursive: true });
      fs.writeFileSync(specFile, '{}');
      const job = {
        id: 'codex-del-1',
        target: 'codex',
        status: 'done',
        readonly: true,
        permissions: 'unrestricted',
        cwd: deletedDir,
        started_at: now,
        finished_at: now,
        spec_file: specFile,
        conversation_id: 'conv-del-1',
        caller_host: 'codex',
        caller_session_id: 'thr-del-1',
        root_caller: { host: 'codex', session_id: 'thr-del-1' },
      };
      const executionId = digest([job.id, job.started_at, job.spec_file, 1]);
      updateState((state) => {
        state.jobs.push(job);
        state.steer_receipts = [
          {
            trajectory_id: trajectoryId,
            job_id: job.id,
            execution_id: executionId,
            operation_id: 'op-deleted-cwd',
            owner_id: digest(['codex', 'thr-del-1']),
            prompt_digest: digest('follow up'),
            method: 'cancel_continue',
            progress: 'stopped',
            reason: null,
            continued_job_id: null,
            updated_at: now,
          },
        ];
      }, deletedDir);
      fs.rmSync(deletedDir, { recursive: true, force: true });

      const receipt = await boardAction(
        {
          surface: 'thread',
          action: 'steer:receipt',
          payload: {
            sessionId: 'thr-del-1',
            workspace: deletedDir,
            trajectoryId,
            id: job.id,
            executionId,
            operationId: 'op-deleted-cwd',
          },
        },
        'thr-del-1'
      );
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.receipt.operation_id, 'op-deleted-cwd');
    } finally {
      if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevCodexBin;
      fs.rmSync(deletedDir, { recursive: true, force: true });
    }
  });
});
