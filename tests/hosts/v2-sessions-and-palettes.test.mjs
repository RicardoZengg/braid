import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliArgs } from '../../src/cli-args.mjs';
import { boardAction, listWorkspaceBoard } from '../helpers/native.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { loadState, updateState, workspaceTrajectoryDir } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

function homeEnv(home, extra = {}) {
  return {
    ...process.env,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    DSH_HOME: path.join(home, 'dsh'),
    CODEX_HOME: path.join(home, 'codex'),
    ANTIGRAVITY_APP_DATA_DIR: path.join(home, 'agy'),
    ...extra,
  };
}

function sendInHome(repo, home, args = [], env = {}) {
  const sent = runBraidInHome(
    ['send', '--to', 'agy', '--json', '--prompt', 'Attribution check', ...args],
    { cwd: repo, home, env }
  );
  assert.equal(sent.code, 0, sent.stderr);
  const jobId = JSON.parse(sent.stdout).job_id;
  const waited = runBraidInHome(['wait', jobId, '--timeout', '10s'], { cwd: repo, home });
  assert.equal(waited.code, 0, waited.stderr || waited.stdout);
  return loadState(repo).jobs.find((job) => job.id === jobId);
}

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

test('CLI send records caller attribution unless flags or env override it', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const cli = sendInHome(repo, home);
    assert.equal(cli.caller_host, 'cli');
    assert.equal(cli.caller_session_id, null);

    const explicit = sendInHome(repo, home, [
      '--caller-host',
      'dsh',
      '--caller-session',
      'sess-1',
      '--caller-title',
      'Title',
    ]);
    assert.equal(explicit.caller_host, 'dsh');
    assert.equal(explicit.caller_session_id, 'sess-1');
    assert.equal(explicit.caller_session_title, 'Title');

    // Env fallback still applies; a session without a host leaves caller_host unset.
    const envSession = sendInHome(repo, home, [], { BRAID_CALLER_SESSION_ID: 'env-sess' });
    assert.equal(envSession.caller_host, null);
    assert.equal(envSession.caller_session_id, 'env-sess');
  });
});

test('CLI send infers agy caller attribution from ANTIGRAVITY_CONVERSATION_ID', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const inferred = sendInHome(repo, home, [], {
      ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-uuid-1',
    });
    assert.equal(inferred.caller_host, 'agy');
    assert.equal(inferred.caller_session_id, 'agy-conv-uuid-1');
    assert.deepEqual(inferred.root_caller, { host: 'agy', session_id: 'agy-conv-uuid-1' });

    // Explicit caller host wins over inferred agy host.
    const explicitHost = sendInHome(repo, home, ['--caller-host', 'dsh'], {
      ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-uuid-1',
    });
    assert.equal(explicitHost.caller_host, 'dsh');
    assert.equal(explicitHost.caller_session_id, 'agy-conv-uuid-1');

    // Explicit BRAID_CALLER_SESSION_ID suppresses agy host inference.
    const explicitSess = sendInHome(repo, home, [], {
      ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-uuid-1',
      BRAID_CALLER_SESSION_ID: 'env-sess',
    });
    assert.equal(explicitSess.caller_host, null);
    assert.equal(explicitSess.caller_session_id, 'env-sess');

    // ANTIGRAVITY_AGENT alone must not infer agy host without ANTIGRAVITY_CONVERSATION_ID.
    const cli = sendInHome(repo, home, [], { ANTIGRAVITY_AGENT: '1' });
    assert.equal(cli.caller_host, 'cli');
    assert.equal(cli.caller_session_id, null);
  });
});

test('board session_tree groups cli dispatches separately from legacy jobs', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    updateState((state) => {
      state.jobs.push(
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
        }
      );
    }, repo);
    const board = listWorkspaceBoard(repo, { env: homeEnv(home) });
    const cli = board.session_tree.sessions.find((s) => s.key === '__cli__');
    const legacy = board.session_tree.sessions.find((s) => s.key === '__legacy__');
    assert.ok(cli, 'expected a __cli__ group');
    assert.equal(cli.kind, 'cli');
    assert.equal(cli.host, 'cli');
    assert.equal(cli.threads[0].head_job_id, 'cli-1');
    assert.ok(legacy, 'expected a __legacy__ group');
    assert.equal(legacy.kind, 'legacy');
    assert.equal(legacy.host, null);
    assert.equal(legacy.threads[0].head_job_id, 'legacy-1');
  });
});

test('session_tree keeps a legacy job and its thread_id continuation in one row', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    updateState((state) => {
      state.jobs.push(
        {
          id: 'codex-legacy-1',
          target: 'codex',
          status: 'done',
          started_at: '2026-12-01T10:00:00.000Z',
          finished_at: '2026-12-01T10:01:00.000Z',
        },
        {
          id: 'codex-legacy-2',
          target: 'codex',
          status: 'done',
          thread_id: 'codex-legacy-1',
          continued_from: 'codex-legacy-1',
          started_at: '2026-12-01T10:02:00.000Z',
          finished_at: '2026-12-01T10:03:00.000Z',
        }
      );
    }, repo);
    const board = listWorkspaceBoard(repo, { env: homeEnv(home) });
    const threads = board.session_tree.sessions.flatMap((s) => s.threads);
    assert.equal(threads.length, 1, JSON.stringify(threads.map((t) => t.thread_key)));
    assert.deepEqual(JSON.parse(threads[0].thread_key), [
      path.basename(workspaceTrajectoryDir(repo)),
      'tid:codex-legacy-1',
    ]);
    assert.equal(threads[0].head_job_id, 'codex-legacy-2');
    assert.equal(threads[0].turn_count, 2);
  });
});

test('session_tree namespaces sessions, groups threads, and isolates hosts', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    updateState((state) => {
      state.jobs.push(
        {
          id: 'j1',
          target: 'codex',
          status: 'done',
          caller_host: 'codex',
          caller_session_id: 'shared-id',
          thread_id: 'th-1',
          started_at: '2026-12-04T10:00:00Z',
          prompt_preview: 'Turn 1 prompt',
        },
        {
          id: 'j2',
          target: 'codex',
          status: 'done',
          caller_host: 'codex',
          caller_session_id: 'shared-id',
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
        }
      );
    }, repo);
    const board = listWorkspaceBoard(repo, { env: homeEnv(home) });
    assert.equal(
      board.jobs.some((job) => job.id === 'j3'),
      false,
      'other-host jobs stay out of the codex board'
    );
    assert.equal(
      board.session_tree.sessions.find((s) => s.key === 'agy:shared-id'),
      undefined
    );
    const session = board.session_tree.sessions.find((s) => s.key === 'codex:shared-id');
    assert.ok(session, 'expected codex:shared-id session');
    assert.equal(session.kind, 'session');
    assert.equal(session.host, 'codex');
    assert.equal(session.session_id, 'shared-id');
    assert.equal(session.threads.length, 1);
    assert.equal(session.threads[0].turn_count, 2);
    assert.equal(session.threads[0].head_job_id, 'j2');
    const legacy = board.session_tree.sessions.find((s) => s.key === '__legacy__');
    assert.ok(legacy);
    assert.equal(legacy.kind, 'legacy');
  });
});

test('session_tree merges hostless and agy jobs into agy:<sid> with titles', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const agyDir = path.join(home, 'agy');
    fs.mkdirSync(path.join(agyDir, 'annotations'), { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'annotations', 'conv-merge-1.pbtxt'),
      'title:"合并后的 AGY 会话"\n'
    );
    updateState((state) => {
      state.jobs.push(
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
        }
      );
    }, repo);
    const trajectoryId = path.basename(workspaceTrajectoryDir(repo));
    const sidecar = await startSidecarServer({
      port: 0,
      workspaceFallback: repo,
      env: homeEnv(home),
    });
    const boardFor = async (conversationId) => {
      const res = await fetch(
        `${sidecar.url}/api/board?workspace=${encodeURIComponent(repo)}` +
          `&trajectoryId=${encodeURIComponent(trajectoryId)}` +
          `&conversationId=${encodeURIComponent(conversationId)}`
      );
      assert.equal(res.status, 200);
      return res.json();
    };
    try {
      const board = await boardFor('conv-merge-1');
      assert.equal(
        board.session_tree.sessions.find((s) => s.key === '__legacy__'),
        undefined
      );
      const merged = board.session_tree.sessions.find((s) => s.key === 'agy:conv-merge-1');
      assert.ok(merged, 'expected merged agy:conv-merge-1 session');
      assert.equal(merged.kind, 'session');
      assert.equal(merged.host, 'agy');
      assert.equal(merged.session_id, 'conv-merge-1');
      assert.equal(merged.title, '合并后的 AGY 会话');
      assert.equal(merged.title_source, 'agy_annotation');
      assert.equal(merged.is_current, true);
      assert.deepEqual(merged.threads.map((t) => t.head_job_id).sort(), ['j-new', 'j-old']);

      const orphan = board.session_tree.sessions.find((s) => s.key === 'unknown:orphan-sid');
      assert.ok(orphan, 'expected hostless session to stay out of __legacy__');
      assert.equal(orphan.kind, 'session');
      assert.equal(orphan.host, null);
      assert.equal(orphan.is_current, false);

      const orphanCurrent = await boardFor('orphan-sid');
      assert.equal(
        orphanCurrent.session_tree.sessions.find((s) => s.key === 'unknown:orphan-sid')?.is_current,
        true
      );
    } finally {
      await sidecar.close();
    }
  });
});

test('archive soft-archives and protects archived and waiting flows from prune', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const now = Date.now();
    const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
    updateState((state) => {
      state.jobs.push(
        {
          id: 'old-archived',
          target: 'codex',
          status: 'done',
          caller_host: 'cli',
          started_at: daysAgo(10),
          finished_at: daysAgo(10),
        },
        {
          id: 'flow-waiting',
          target: 'flow',
          status: 'attention',
          caller_host: 'cli',
          started_at: daysAgo(10),
          finished_at: daysAgo(10),
          workflow: { phase: 'waiting_approval' },
        },
        {
          id: 'old-drop-1',
          target: 'codex',
          status: 'done',
          caller_host: 'cli',
          started_at: daysAgo(9),
          finished_at: daysAgo(9),
        },
        {
          id: 'newest-1',
          target: 'codex',
          status: 'done',
          caller_host: 'cli',
          started_at: daysAgo(1),
          finished_at: daysAgo(1),
        }
      );
    }, repo);
    const env = homeEnv(home);
    const trajectoryId = path.basename(workspaceTrajectoryDir(repo));
    const archive = (extra = {}) =>
      boardAction(
        {
          surface: 'global',
          action: 'archive',
          payload: {
            workspace: repo,
            trajectoryId,
            ids: ['old-archived'],
            archived: true,
            includeThread: false,
            ...extra,
          },
        },
        null,
        { env }
      );
    const first = await archive();
    assert.equal(first.ok, true);
    assert.deepEqual(first.updated, ['old-archived']);
    assert.deepEqual(first.skipped, []);
    const repeat = await archive();
    assert.equal(repeat.ok, true);
    assert.deepEqual(repeat.updated, []);
    assert.deepEqual(repeat.skipped, [{ id: 'old-archived', reason: 'already_at_target' }]);
    assert.ok(loadState(repo).jobs.find((job) => job.id === 'old-archived').archived_at);

    const dry = runBraidInHome(['prune', '--older-than', '5d', '--dry-run', '--json'], {
      cwd: repo,
      home,
    });
    assert.equal(dry.code, 0, dry.stderr);
    const dryBody = JSON.parse(dry.stdout);
    assert.deepEqual(dryBody.matched_ids, ['old-drop-1']);
    assert.deepEqual(dryBody.deleted_ids, []);
    assert.equal(dryBody.protected_count, 2);

    const applied = runBraidInHome(['prune', '--older-than', '5d', '--json'], { cwd: repo, home });
    assert.equal(applied.code, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).deleted_ids, ['old-drop-1']);
    const remaining = loadState(repo)
      .jobs.map((job) => job.id)
      .sort();
    assert.deepEqual(remaining, ['flow-waiting', 'newest-1', 'old-archived']);
  });
});
