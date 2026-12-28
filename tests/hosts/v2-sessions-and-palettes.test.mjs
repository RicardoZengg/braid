import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs } from '../../src/cli-args.mjs';
import {
  clearHostSessionsCache,
  decodePbtxtTitle,
  extractSessionRefsFromJobs,
  normalizeHostId,
  resolveHostSessions,
} from '../../src/host-sessions.mjs';
import {
  archiveWorkspaceJobs,
  deleteTrajectoryById,
  deleteWorkspaceJobs,
  listAllTrajectories,
} from '../../src/job-manage.mjs';
import { loadState, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { buildSessionTree, buildThreadSizeIndex } from '../../src/session-tree.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { resolveJobAttribution } from '../../src/worker-shared.mjs';
import { withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';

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

test('buildSessionTree keeps a legacy job and its thread_id continuation in one row', () => {
  const legacy = {
    id: 'codex-legacy-1',
    target: 'codex',
    status: 'done',
    started_at: '2026-12-01T10:00:00.000Z',
    finished_at: '2026-12-01T10:01:00.000Z',
  };
  const continuation = {
    id: 'codex-legacy-2',
    target: 'codex',
    status: 'done',
    thread_id: 'codex-legacy-1',
    continued_from: 'codex-legacy-1',
    started_at: '2026-12-01T10:02:00.000Z',
    finished_at: '2026-12-01T10:03:00.000Z',
  };
  const sizes = buildThreadSizeIndex([legacy, continuation]);
  assert.equal(sizes.get('codex-legacy-1'), 2);
  assert.equal(sizes.get('codex-legacy-2'), 2);

  const tree = buildSessionTree([legacy, continuation]);
  const threads = tree.sessions.flatMap((s) => s.threads);
  assert.equal(threads.length, 1, JSON.stringify(threads.map((t) => t.thread_key)));
  assert.equal(threads[0].thread_key, 'tid:codex-legacy-1');
  assert.equal(threads[0].head_job_id, 'codex-legacy-2');
  assert.equal(threads[0].turn_count, 2);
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
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ maxRetainedJobs: 2, maxRetainedDays: 0 })
    );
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
      assert.deepEqual(archRes.updated, ['old-archived']);
      const repeatArchive = archiveWorkspaceJobs(repo, { ids: ['old-archived'], archived: true });
      assert.equal(repeatArchive.ok, true);
      assert.deepEqual(repeatArchive.updated, []);
      assert.deepEqual(repeatArchive.skipped, [
        { id: 'old-archived', reason: 'already_at_target' },
      ]);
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

test('resolveJobAttribution infers caller_host agy from ANTIGRAVITY_CONVERSATION_ID', () => {
  const keys = [
    'BRAID_CALLER_HOST',
    'BRAID_CALLER_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'BRAID_CALLER_SESSION_TITLE',
    'ANTIGRAVITY_AGENT',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    process.env.ANTIGRAVITY_CONVERSATION_ID = 'agy-conv-uuid-1';
    const inferred = resolveJobAttribution(null, null);
    assert.equal(inferred.caller_host, 'agy');
    assert.equal(inferred.caller_session_id, 'agy-conv-uuid-1');
    assert.deepEqual(inferred.root_caller, { host: 'agy', session_id: 'agy-conv-uuid-1' });

    // Explicit caller host wins over inferred agy host.
    const explicitHost = resolveJobAttribution('dsh', null);
    assert.equal(explicitHost.caller_host, 'dsh');
    assert.equal(explicitHost.caller_session_id, 'agy-conv-uuid-1');

    // Explicit BRAID_CALLER_SESSION_ID suppresses agy host inference.
    process.env.BRAID_CALLER_SESSION_ID = 'env-sess';
    const explicitSess = resolveJobAttribution(null, null);
    assert.equal(explicitSess.caller_host, null);
    assert.equal(explicitSess.caller_session_id, 'env-sess');

    // ANTIGRAVITY_AGENT alone must not infer agy host without ANTIGRAVITY_CONVERSATION_ID.
    delete process.env.BRAID_CALLER_SESSION_ID;
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    process.env.ANTIGRAVITY_AGENT = '1';
    const cli = resolveJobAttribution(null, null);
    assert.equal(cli.caller_host, 'cli');
    assert.equal(cli.caller_session_id, null);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('resolveHostSessions recovers title and infers host for hostless session refs', () => {
  clearHostSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-hostless-sess-'));
  try {
    const dshHome = path.join(tmp, 'dsh');
    const agyDir = path.join(tmp, 'agy');
    fs.mkdirSync(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'annotations', 'conv-legacy-agy.pbtxt'),
      'title:"历史 Antigravity 会话标题"\n'
    );
    fs.writeFileSync(
      path.join(dshHome, 'storages', 'session_projcache', 'sessions', 'dsh-legacy-1.json'),
      JSON.stringify({ record: { rows: { title: { val: '历史 DSH 会话标题' } } } })
    );

    const res = resolveHostSessions(
      [
        { host: null, sessionId: 'conv-legacy-agy' },
        { host: null, sessionId: 'dsh-legacy-1' },
        { host: null, sessionId: 'live-only-1' },
      ],
      {
        dshHome,
        agyDir,
        liveTitles: { 'live-only-1': '当前实时会话' },
        currentHost: 'agy',
        fresh: true,
      }
    );

    for (const key of ['unknown:conv-legacy-agy', 'agy:conv-legacy-agy']) {
      assert.equal(res.byKey[key].title, '历史 Antigravity 会话标题');
      assert.equal(res.byKey[key].source, 'agy_annotation');
      assert.equal(res.byKey[key].host, 'agy');
      assert.equal(res.byKey[key].has_title, true);
    }
    for (const key of ['unknown:dsh-legacy-1', 'dsh:dsh-legacy-1']) {
      assert.equal(res.byKey[key].title, '历史 DSH 会话标题');
      assert.equal(res.byKey[key].source, 'dsh_projcache');
      assert.equal(res.byKey[key].host, 'dsh');
    }
    for (const key of ['unknown:live-only-1', 'agy:live-only-1']) {
      assert.equal(res.byKey[key].title, '当前实时会话');
      assert.equal(res.byKey[key].source, 'live');
      assert.equal(res.byKey[key].host, 'agy');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildSessionTree merges pre-fix host:null and post-fix host:agy jobs into agy:<sid>', () => {
  clearHostSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-merge-sess-'));
  try {
    const dshHome = path.join(tmp, 'dsh');
    const agyDir = path.join(tmp, 'agy');
    fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'annotations', 'conv-merge-1.pbtxt'),
      'title:"合并后的 AGY 会话"\n'
    );

    const jobs = [
      {
        id: 'j-old',
        target: 'codex',
        status: 'done',
        caller_host: null,
        caller_session_id: 'conv-merge-1',
        started_at: '2026-12-04T10:00:00Z',
        prompt_preview: 'Pre-fix job',
      },
      {
        id: 'j-new',
        target: 'dsh',
        status: 'done',
        caller_host: 'agy',
        caller_session_id: 'conv-merge-1',
        started_at: '2026-12-05T10:00:00Z',
        prompt_preview: 'Post-fix job',
      },
      {
        id: 'j-orphan',
        target: 'codex',
        status: 'done',
        caller_host: null,
        caller_session_id: 'orphan-sid',
        started_at: '2026-12-03T10:00:00Z',
        prompt_preview: 'Hostless without annotation',
      },
    ];

    const resolved = resolveHostSessions(extractSessionRefsFromJobs(jobs), {
      dshHome,
      agyDir,
      fresh: true,
    });
    const tree = buildSessionTree(jobs, {
      hostSessionsByKey: resolved.byKey,
      currentSessionId: 'conv-merge-1',
      currentHost: 'agy',
    });

    assert.equal(
      tree.sessions.find((s) => s.key === '__legacy__'),
      undefined
    );
    const merged = tree.sessions.find((s) => s.key === 'agy:conv-merge-1');
    assert.ok(merged, 'expected merged agy:conv-merge-1 session');
    assert.equal(merged.kind, 'session');
    assert.equal(merged.host, 'agy');
    assert.equal(merged.session_id, 'conv-merge-1');
    assert.equal(merged.title, '合并后的 AGY 会话');
    assert.equal(merged.title_source, 'agy_annotation');
    assert.equal(merged.is_current, true);
    assert.deepEqual(merged.threads.map((t) => t.head_job_id).sort(), ['j-new', 'j-old']);

    const orphan = tree.sessions.find((s) => s.key === 'unknown:orphan-sid');
    assert.ok(orphan, 'expected hostless session to stay out of __legacy__');
    assert.equal(orphan.kind, 'session');
    assert.equal(orphan.host, null);
    assert.equal(orphan.is_current, false);

    const orphanCurrentTree = buildSessionTree(jobs, {
      hostSessionsByKey: resolved.byKey,
      currentSessionId: 'orphan-sid',
      currentHost: 'agy',
    });
    assert.equal(
      orphanCurrentTree.sessions.find((s) => s.key === 'unknown:orphan-sid')?.is_current,
      true
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('listWorkspaceBoard forwards currentHost so hostless live sessions resolve host', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      updateState((st) => {
        st.jobs.push({
          id: 'j-live-hostless',
          target: 'codex',
          status: 'done',
          caller_host: null,
          caller_session_id: 'conv-live-1',
          started_at: new Date(Date.now() - 60_000).toISOString(),
        });
      }, repo);
      const board = listWorkspaceBoard(repo, {
        callerSessionId: 'conv-live-1',
        currentHost: 'agy',
        liveTitles: { 'conv-live-1': '实时 AGY 标题' },
      });
      const sess = board.session_tree.sessions.find((s) => s.key === 'agy:conv-live-1');
      assert.ok(sess, 'expected agy:conv-live-1 session');
      assert.equal(sess.host, 'agy');
      assert.equal(sess.title, '实时 AGY 标题');
      assert.equal(sess.is_current, true);
      assert.equal(
        board.session_tree.sessions.find((s) => s.key === '__legacy__'),
        undefined
      );
    } finally {
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
    }
  });
});

test('normalizeHostId and host isolation work across board and trajectories', async () => {
  assert.equal(normalizeHostId(' Antigravity '), 'agy');
  assert.equal(normalizeHostId('deepseek-harness'), 'dsh');
  assert.equal(normalizeHostId('CLAUDE-CODE'), 'claude');
  assert.equal(normalizeHostId('codex-cli'), 'codex');
  assert.equal(normalizeHostId('Grok-CLI'), 'grok');
  assert.equal(normalizeHostId('  '), null);
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const mk = (id, host, hhmm, extra) => ({
    id,
    target: 'codex',
    status: 'done',
    caller_host: host,
    started_at: `${day}T${hhmm}:00Z`,
    finished_at: `${day}T${hhmm}:30Z`,
    ...extra,
  });
  const sum = (t) => `${t.total}/${t.done}/${t.error}/${t.archived}/${t.last_activity_at}`;
  await withTempWorkspaces(2, async ({ repos: [sharedRepo, dshRepo], home }) => {
    updateState((st) => {
      st.jobs.push(
        mk('j-agy', 'agy', '09:00', { caller_session_id: 'a1', archived_at: `${day}T09:06Z` }),
        mk('j-dsh', 'dsh', '11:00', { caller_session_id: 'd1', status: 'error' }),
        mk('j-dsh-cont', 'agy', '10:02', {
          root_caller: { host: 'dsh', session_id: 'd1' },
          continued_from: 'j-dsh',
          thread_id: 'j-dsh',
        }),
        mk('j-cli', 'cli', '10:00', { target: 'dsh' })
      );
    }, sharedRepo);
    updateState((st) => {
      st.jobs.push(mk('dsh-only', 'dsh', '12:00', { caller_session_id: 'd2' }));
    }, dshRepo);
    const boardIds = (h) =>
      listWorkspaceBoard(sharedRepo, h ? { currentHost: h } : {})
        .jobs.map((j) => j.id)
        .sort()
        .join(',');
    assert.equal(boardIds('agy'), 'j-agy,j-cli');
    assert.equal(boardIds('dsh'), 'j-cli,j-dsh,j-dsh-cont');
    assert.equal(boardIds(null), 'j-agy,j-cli,j-dsh,j-dsh-cont');

    const ghostId = 'ghost-empty-traj';
    fs.mkdirSync(path.join(home, 'trajectories', ghostId), { recursive: true });
    fs.writeFileSync(path.join(home, 'trajectories', ghostId, 'state.json'), '{"jobs":[]}\n');
    const [sharedId, dshOnlyId] = [sharedRepo, dshRepo].map((r) =>
      path.basename(workspaceStateDir(r))
    );
    const agyList = listAllTrajectories({ currentHost: 'agy' });
    assert.equal(
      agyList.some((t) => t.id === dshOnlyId),
      false
    );
    assert.ok(agyList.some((t) => t.id === ghostId));
    assert.equal(sum(agyList.find((t) => t.id === sharedId)), `2/2/0/1/${day}T10:00:30Z`);
    const dshList = listAllTrajectories({ currentHost: 'dsh' });
    assert.ok(dshList.some((t) => t.id === dshOnlyId) && dshList.some((t) => t.id === ghostId));
    assert.equal(sum(dshList.find((t) => t.id === sharedId)), `3/2/1/0/${day}T11:00:30Z`);
    assert.equal((await deleteWorkspaceJobs(sharedRepo, { ids: ['j-agy', 'j-cli'] })).ok, true);
    assert.equal(
      listAllTrajectories({ currentHost: 'agy' }).some((t) => t.id === sharedId),
      false
    );
    const delTraj = deleteTrajectoryById(sharedId);
    assert.equal(delTraj.ok, false);
    assert.equal(delTraj.status, 409);
  });
});
