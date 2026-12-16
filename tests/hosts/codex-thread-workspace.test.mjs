import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { openMcpSession } from '../helpers/mcp.mjs';
import { resolveCodexThreadWorkspace } from '../../src/codex-board.mjs';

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
