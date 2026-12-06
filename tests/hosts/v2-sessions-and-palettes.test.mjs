import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs } from '../../src/cli-args.mjs';
import {
  clearHostSessionsCache,
  decodePbtxtTitle,
  resolveHostSessions,
} from '../../src/host-sessions.mjs';
import { archiveWorkspaceJobs } from '../../src/job-manage.mjs';
import { loadState, updateState } from '../../src/job-store.mjs';
import { buildSessionTree } from '../../src/session-tree.mjs';
import { resolveJobAttribution } from '../../src/worker-shared.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

test('parseCliArgs accepts explicit caller attribution flags', () => {
  const { opts } = parseCliArgs([
    'send',
    '--to',
    'dsh',
    '--caller-host',
    'dsh',
    '--caller-session',
    'sess-42',
    '--caller-title',
    'My session',
    '--prompt',
    'do it',
  ]);
  assert.equal(opts.callerHost, 'dsh');
  assert.equal(opts.callerSession, 'sess-42');
  assert.equal(opts.callerTitle, 'My session');
  // Existing flags stay intact.
  assert.equal(opts.to, 'dsh');
  assert.equal(opts.prompt, 'do it');

  // Inline `=` form and the `--caller-session=...` alias both work.
  const inline = parseCliArgs(['send', '--caller-host=codex', '--caller-session=abc']).opts;
  assert.equal(inline.callerHost, 'codex');
  assert.equal(inline.callerSession, 'abc');

  // A missing value is still a hard error.
  assert.throws(() => parseCliArgs(['send', '--caller-host']));
});

test('resolveJobAttribution records caller_host cli when no host or session is known', () => {
  const saved = {
    host: process.env.BRAID_CALLER_HOST,
    sid: process.env.BRAID_CALLER_SESSION_ID,
    agy: process.env.ANTIGRAVITY_CONVERSATION_ID,
    title: process.env.BRAID_CALLER_SESSION_TITLE,
  };
  for (const key of [
    'BRAID_CALLER_HOST',
    'BRAID_CALLER_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'BRAID_CALLER_SESSION_TITLE',
  ]) {
    delete process.env[key];
  }
  try {
    const cli = resolveJobAttribution(null, null);
    assert.equal(cli.caller_host, 'cli');
    assert.equal(cli.caller_session_id, null);

    // Explicit flags win and suppress the cli default.
    const explicit = resolveJobAttribution('dsh', 'sess-1', null, null, 'Title');
    assert.equal(explicit.caller_host, 'dsh');
    assert.equal(explicit.caller_session_id, 'sess-1');
    assert.equal(explicit.caller_session_title, 'Title');

    // Env fallback still applies.
    process.env.BRAID_CALLER_SESSION_ID = 'env-sess';
    assert.equal(resolveJobAttribution(null, null).caller_host, null);
    assert.equal(resolveJobAttribution(null, null).caller_session_id, 'env-sess');
  } finally {
    for (const [key, val] of [
      ['BRAID_CALLER_HOST', saved.host],
      ['BRAID_CALLER_SESSION_ID', saved.sid],
      ['ANTIGRAVITY_CONVERSATION_ID', saved.agy],
      ['BRAID_CALLER_SESSION_TITLE', saved.title],
    ]) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

test('buildSessionTree groups cli dispatches separately from legacy jobs', () => {
  const tree = buildSessionTree(
    [
      {
        id: 'cli-1',
        target: 'dsh',
        status: 'done',
        caller_host: 'cli',
        caller_session_id: null,
        started_at: '2026-12-05T10:00:00Z',
        prompt_preview: 'Shell dispatch',
      },
      {
        id: 'legacy-1',
        target: 'codex',
        status: 'done',
        started_at: '2026-12-04T10:00:00Z',
        prompt_preview: 'Old job with no attribution',
      },
    ],
    {}
  );
  const cli = tree.sessions.find((s) => s.key === '__cli__');
  const legacy = tree.sessions.find((s) => s.key === '__legacy__');
  assert.ok(cli, 'expected a __cli__ group');
  assert.equal(cli.kind, 'cli');
  assert.equal(cli.host, 'cli');
  assert.equal(cli.threads[0].head_job_id, 'cli-1');
  assert.ok(legacy, 'expected a __legacy__ group');
  assert.equal(legacy.kind, 'legacy');
  assert.equal(legacy.host, null);
  assert.equal(legacy.threads[0].head_job_id, 'legacy-1');
});

test('decodePbtxtTitle decodes UTF-8, octal escapes, quotes, and rejects junk', () => {
  assert.equal(
    decodePbtxtTitle('title:"Braid 委派任务功能优化设计" last_user_view_time:{seconds:1}'),
    'Braid 委派任务功能优化设计'
  );
  // "委派" in UTF-8 octal bytes: E5 A7 94 E6 B4 BE -> \345\247\224\346\264\276
  assert.equal(decodePbtxtTitle('title: "\\345\\247\\224\\346\\264\\276" " \\"A\\""'), '委派 "A"');
  assert.equal(decodePbtxtTitle('last_user_view_time:{seconds:123}'), null);
  assert.equal(decodePbtxtTitle('title:"unterminated'), null);
});

test('resolveHostSessions reads DSH projcache (single + aggregate) and AGY pbtxt cleanly', () => {
  clearHostSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-host-sess-'));
  try {
    const dshHome = path.join(tmp, 'dsh');
    const agyDir = path.join(tmp, 'agy');
    fs.mkdirSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });

    fs.writeFileSync(
      path.join(dshHome, 'storages', 'session_projcache', 'sessions', 'session-1.json'),
      JSON.stringify({
        version: 1,
        record: { rows: { title: { val: '模型编排器像素滑动变阻器UI优化' } } },
      })
    );
    fs.writeFileSync(
      path.join(dshHome, 'storages', 'session_projcache.json'),
      JSON.stringify({
        tables: { sessions: { 'session-2': { rows: { title: { val: '总缓存会话标题' } } } } },
      })
    );
    fs.writeFileSync(
      path.join(agyDir, 'annotations', 'conv-agy-1.pbtxt'),
      'title:"Braid 委派任务功能优化设计"\n'
    );

    const res = resolveHostSessions(
      [
        { host: 'dsh', sessionId: 'session-1' },
        { host: 'dsh', sessionId: 'session-2' },
        { host: 'agy', sessionId: 'conv-agy-1' },
        { host: 'agy', sessionId: 'conv-missing' },
        { host: 'dsh', sessionId: 'conv-agy-1' },
      ],
      { dshHome, agyDir, fresh: true }
    );
    assert.equal(res.byKey['dsh:session-1'].title, '模型编排器像素滑动变阻器UI优化');
    assert.equal(res.byKey['dsh:session-1'].source, 'dsh_projcache');
    assert.equal(res.byKey['dsh:session-2'].title, '总缓存会话标题');
    assert.equal(res.byKey['dsh:session-2'].source, 'dsh_projcache_agg');
    assert.equal(res.byKey['agy:conv-agy-1'].title, 'Braid 委派任务功能优化设计');
    assert.equal(res.byKey['agy:conv-missing'].has_title, false);
    assert.equal(res.byKey['dsh:conv-agy-1'].has_title, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildSessionTree namespaces host:sessionId, groups threads, avoids fakes', () => {
  const jobs = [
    {
      id: 'j1',
      target: 'agy',
      status: 'done',
      root_caller: { host: 'dsh', session_id: 'shared-id' },
      thread_id: 'th-1',
      started_at: '2026-12-04T10:00:00Z',
      prompt_preview: 'Turn 1 prompt',
    },
    {
      id: 'j2',
      target: 'agy',
      status: 'done',
      root_caller: { host: 'dsh', session_id: 'shared-id' },
      caller_host: 'agy',
      caller_session_id: 'other-id',
      thread_id: 'th-1',
      continued_from: 'j1',
      started_at: '2026-12-04T10:05:00Z',
      prompt_preview: 'Turn 2 prompt',
    },
    {
      id: 'j3',
      target: 'codex',
      status: 'done',
      caller_host: 'agy',
      caller_session_id: 'shared-id',
      started_at: '2026-12-04T10:02:00Z',
      prompt_preview: 'AGY task prompt',
    },
    {
      id: 'j4',
      target: 'codex',
      status: 'done',
      started_at: '2026-12-04T09:00:00Z',
      prompt_preview: 'Old legacy job',
    },
  ];
  const tree = buildSessionTree(jobs, {
    hostSessionsByKey: {
      'dsh:shared-id': { title: 'DSH 真实标题', source: 'dsh_projcache', has_title: true },
    },
  });
  assert.equal(tree.sessions.length, 3);
  const dshSess = tree.sessions.find((s) => s.key === 'dsh:shared-id');
  const agySess = tree.sessions.find((s) => s.key === 'agy:shared-id');
  const legacy = tree.sessions.find((s) => s.key === '__legacy__');
  assert.equal(dshSess.title, 'DSH 真实标题');
  assert.equal(dshSess.threads.length, 1);
  assert.equal(dshSess.threads[0].turn_count, 2);
  assert.equal(agySess.title, null);
  assert.equal(legacy.kind, 'legacy');
});

test('archiveWorkspaceJobs soft-archives and protects archived jobs from prune', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const savedCfg = process.env.BRAID_CONFIG_DIR;
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ maxRetainedJobs: 2 }));
    try {
      updateState((st) => {
        st.jobs.push(
          {
            id: 'old-archived',
            target: 'codex',
            status: 'done',
            finished_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'flow-waiting',
            target: 'flow',
            status: 'attention',
            finished_at: '2026-01-02T00:00:00Z',
            workflow: { phase: 'waiting_approval' },
          }
        );
      }, repo);
      const archRes = archiveWorkspaceJobs(repo, { ids: ['old-archived'], archived: true });
      assert.equal(archRes.ok, true);
      updateState((st) => {
        st.jobs.push(
          {
            id: 'old-drop-1',
            target: 'codex',
            status: 'done',
            finished_at: '2026-01-03T00:00:00Z',
          },
          {
            id: 'old-keep-1',
            target: 'codex',
            status: 'done',
            finished_at: '2026-01-04T00:00:00Z',
          },
          { id: 'newest-1', target: 'codex', status: 'done', finished_at: '2026-01-06T00:00:00Z' }
        );
      }, repo);
      const remaining = loadState(repo).jobs.map((j) => j.id);
      assert.ok(remaining.includes('old-archived'));
      assert.ok(remaining.includes('flow-waiting'));
      assert.ok(remaining.includes('newest-1'));
      assert.equal(remaining.includes('old-drop-1'), false);
    } finally {
      if (savedCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfg;
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
    }
  });
});
