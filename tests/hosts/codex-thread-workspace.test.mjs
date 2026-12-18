import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { openMcpSession } from '../helpers/mcp.mjs';
import { boardAction, resolveCodexThreadWorkspace } from '../../src/codex-board.mjs';
import { clearHostSessionSyncCache } from '../../src/host-session-sync.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { clearRepoFamilyCaches } from '../../src/repo-family.mjs';

const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync || null;

function sameRealPath(actual, expected) {
  assert.ok(actual, `expected workspace path matching ${expected}, got ${actual}`);
  assert.equal(fs.realpathSync.native(actual), fs.realpathSync.native(expected));
}

function seedStateDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL)');
    const stmt = db.prepare('INSERT INTO threads (id, cwd) VALUES (?, ?)');
    for (const [id, cwd] of rows) stmt.run(id, cwd);
  } finally {
    db.close();
  }
}

function writeRollout(codexHome, subDir, name, firstLine) {
  const dir = path.join(codexHome, subDir);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(firstLine)}\n{"type":"event_msg","payload":{}}\n`;
  fs.writeFileSync(path.join(dir, name), content, 'utf8');
}

test('resolveCodexThreadWorkspace rejects unsafe IDs and relative/missing paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-ws-unit-'));
  try {
    const codexHome = path.join(tmp, 'codex-home');
    writeRollout(codexHome, 'sessions/2026/12/16', 'rollout-2026-12-16-thr-rel.jsonl', {
      type: 'session_meta',
      payload: { id: 'thr-rel', cwd: './relative/dir' },
    });
    for (const bad of ['', null, '../escape', 'a/b', 'a\\b', 'bad\0id']) {
      assert.equal(resolveCodexThreadWorkspace(bad, { codexHome }), null);
    }
    assert.equal(resolveCodexThreadWorkspace('thr-rel', { codexHome }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Codex thread context auto-resolves workspace from sqlite and rollout fallback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-ws-'));
  const workA = path.join(tmp, 'repo-a');
  const workASub = path.join(workA, 'packages', 'sub');
  const workB = path.join(tmp, 'plain-b');
  const goneDir = path.join(tmp, 'deleted-dir');
  const cfg = path.join(tmp, 'cfg');
  const codexHome = path.join(tmp, 'codex-home');
  fs.mkdirSync(workASub, { recursive: true });
  fs.mkdirSync(workB, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: workA });

  if (DatabaseSync) {
    const extendedWorkB = process.platform === 'win32' ? `\\\\?\\${workB}` : workB;
    seedStateDb(path.join(codexHome, 'state_4.sqlite'), [['thr-sqlite', workA]]);
    seedStateDb(path.join(codexHome, 'state_5.sqlite'), [
      ['thr-sqlite', extendedWorkB],
      ['thr-sub', workASub],
      ['thr-gone', goneDir],
      ['thr-multi', workB],
    ]);
  }
  writeRollout(codexHome, 'sessions/2026/12/16', 'rollout-2026-12-16T09-00-00-x-thr-roll.jsonl', {
    type: 'session_meta',
    payload: { id: 'x-thr-roll', cwd: workA },
  });
  writeRollout(codexHome, 'sessions/2026/12/16', 'rollout-2026-12-16T09-00-01-thr-roll.jsonl', {
    type: 'session_meta',
    payload: { id: 'thr-roll', cwd: workB, base_instructions: 'p'.repeat(70_000) },
  });
  writeRollout(codexHome, 'archived_sessions', 'rollout-2026-12-15T09-00-00-thr-arch.jsonl', {
    type: 'session_meta',
    payload: { id: 'thr-arch', cwd: workA },
  });

  const { rpc, close } = openMcpSession(MCP_SERVER, {
    ...process.env,
    BRAID_CONFIG_DIR: cfg,
    BRAID_HOME: cfg,
    CODEX_HOME: codexHome,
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
  const sendAndWait = async (sessionId, workspace) => {
    const sent = await call(
      'braid_send',
      { cwd: workspace, to: 'codex', readonly: true, prompt: 'seed ' + sessionId },
      { threadId: sessionId }
    );
    const job = JSON.parse(sent.content[0].text);
    const waited = await call('braid_wait', { cwd: workspace, id: job.job_id, timeout: '30s' });
    assert.equal(waited.isError, false, JSON.stringify(waited.content));
  };
  const contextOf = async (sessionId) => {
    const res = await call(
      'braid_board',
      { surface: 'thread', action: 'context', payload: {} },
      { threadId: sessionId }
    );
    return res.structuredContent;
  };

  try {
    await rpc('initialize', {
      clientInfo: { name: 'codex-mcp-client' },
      protocolVersion: '2025-11-25',
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
    });
    // Seed two Codex-visible workspaces so fallback would otherwise show a 2-workspace picker.
    await sendAndWait('seed-a', workA);
    await sendAndWait('seed-b', workB);

    if (DatabaseSync) {
      const sqliteCtx = await contextOf('thr-sqlite');
      assert.equal(sqliteCtx.identified, true);
      assert.equal(sqliteCtx.workspace.startsWith('\\\\?\\'), false);
      sameRealPath(sqliteCtx.workspace, workB);
      assert.equal(sqliteCtx.roots.length, 1);
      sameRealPath(sqliteCtx.roots[0], workB);

      const subCtx = await contextOf('thr-sub');
      sameRealPath(subCtx.workspace, workA);

      const goneCtx = await contextOf('thr-gone');
      assert.equal(goneCtx.workspace, null);
      assert.equal(goneCtx.roots.length, 2);
    }

    const rollCtx = await contextOf('thr-roll');
    sameRealPath(rollCtx.workspace, workB);
    assert.equal(rollCtx.roots.length, 1);

    const archCtx = await contextOf('thr-arch');
    sameRealPath(archCtx.workspace, workA);

    const unknownCtx = await contextOf('thr-unknown');
    assert.equal(unknownCtx.identified, true);
    assert.equal(unknownCtx.workspace, null);
    assert.equal(unknownCtx.roots.length, 2);

    // Active Braid jobs across two workspaces in the same thread still require disambiguation.
    await sendAndWait('thr-multi', workA);
    await sendAndWait('thr-multi', workB);
    const multiCtx = await contextOf('thr-multi');
    assert.equal(multiCtx.workspace, null);
    assert.equal(multiCtx.roots.length, 2);
  } finally {
    await close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test(
  'boardAction schedules background Codex deleted-thread sync with isolated CODEX_HOME',
  { skip: !DatabaseSync },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-sync-board-'));
    const workspace = path.join(tmp, 'repo');
    const braidHome = path.join(tmp, 'braid-home');
    const codexHome = path.join(tmp, 'codex-home');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
      cwd: workspace,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(init.status, 0, init.stderr || 'git init failed');
    seedStateDb(path.join(codexHome, 'state_5.sqlite'), [['thr-alive', workspace]]);

    const prevEnv = {
      BRAID_HOME: process.env.BRAID_HOME,
      BRAID_CONFIG_DIR: process.env.BRAID_CONFIG_DIR,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    process.env.BRAID_HOME = braidHome;
    process.env.BRAID_CONFIG_DIR = braidHome;
    process.env.CODEX_HOME = codexHome;
    clearHostSessionSyncCache();
    clearRepoFamilyCaches();

    const write = (jobs) => {
      updateState((state) => {
        for (const job of jobs) {
          state.jobs.push(job);
          state.sessions[job.id] = { session_id: job.root_caller.session_id };
        }
      }, workspace);
      clearRepoFamilyCaches();
    };
    const makeCodexJob = (id, sessionId) => ({
      id,
      target: 'codex',
      status: 'done',
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      root_caller: { host: 'codex', session_id: sessionId, title_snapshot: 'Codex thread' },
    });
    const stateFile = path.join(workspaceStateDir(workspace), 'state.json');
    const ids = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).jobs.map((job) => job.id);
    const waitFor = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return predicate();
    };

    try {
      write([makeCodexJob('codex-gone-ctx', 'thr-gone'), makeCodexJob('codex-alive', 'thr-alive')]);
      const ctx = await boardAction({ surface: 'global', action: 'context', payload: {} }, null);
      const trajectoryId = ctx.primary;
      assert.ok(trajectoryId, 'expected a primary trajectory for the seeded workspace');
      assert.ok(
        ctx.primaryBoard.jobs.some((job) => job.id === 'codex-gone-ctx'),
        'context snapshot is returned before background pruning'
      );
      assert.equal(
        await waitFor(() => !ids().includes('codex-gone-ctx')),
        true,
        'global context schedules the deleted-thread sweep'
      );
      assert.deepEqual(ids(), ['codex-alive']);

      // The same scope is throttled for 15s: a new deleted thread is probed on a later scan.
      write([makeCodexJob('codex-gone-throttle', 'thr-gone-throttle')]);
      await boardAction({ surface: 'global', action: 'context', payload: {} }, null);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(ids().includes('codex-gone-throttle'), 'repeated global context is throttled');

      // A workspace that opted out skips its thread-level list sweep.
      fs.mkdirSync(path.join(workspace, '.braid'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.braid', 'config.json'),
        `${JSON.stringify({ pruneDeletedHostSessions: false })}\n`
      );
      clearHostSessionSyncCache();
      write([makeCodexJob('codex-gone-optout', 'thr-gone-optout')]);
      const listed = await boardAction(
        { surface: 'thread', action: 'list', payload: { sessionId: 'thr-gone-optout', workspace } },
        'thr-gone-optout'
      );
      assert.equal(listed.ok, true);
      assert.ok(listed.jobs.some((job) => job.id === 'codex-gone-optout'));
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(ids().includes('codex-gone-optout'), 'opted-out workspace keeps its jobs');

      // Re-enabling pruning and hitting global list sweeps the remaining deleted threads.
      fs.rmSync(path.join(workspace, '.braid', 'config.json'));
      clearHostSessionSyncCache();
      write([makeCodexJob('codex-gone-list', 'thr-gone-list')]);
      const listedGlobal = await boardAction(
        { surface: 'global', action: 'list', payload: { trajectoryId } },
        null
      );
      assert.equal(listedGlobal.ok, true);
      assert.ok(listedGlobal.jobs.some((job) => job.id === 'codex-gone-list'));
      assert.equal(
        await waitFor(() => {
          const current = ids();
          return current.length === 1 && current[0] === 'codex-alive';
        }),
        true,
        'global list sweeps deleted threads in the background'
      );
    } finally {
      clearHostSessionSyncCache();
      clearRepoFamilyCaches();
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);
