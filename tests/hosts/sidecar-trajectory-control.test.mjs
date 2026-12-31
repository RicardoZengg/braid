import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { workspaceTrajectoryDir } from '../helpers/state.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

// BUG-17: a trajectory dir whose id no longer matches workspaceTrajectoryDir(cwd)
// (legacy hash, case/symlink drift) must still serve detail/export/archive/delete.
function writeLegacyTrajectory(home, repo) {
  const trajDir = path.join(home, 'trajectories', 'legacy-hash-drift');
  fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
  const job = {
    id: 'agy-legacy-1',
    target: 'agy',
    status: 'done',
    cwd: repo,
    started_at: '2026-01-01T00:00:00.000Z',
    finished_at: '2026-01-01T00:05:00.000Z',
    workspace_delta: ['M  src/demo.mjs'],
  };
  fs.writeFileSync(
    path.join(trajDir, 'state.json'),
    JSON.stringify({ workspace_root: null, jobs: [job], sessions: {} }, null, 2)
  );
  return { trajDir, job };
}

async function withSidecar(fn) {
  const sidecar = await startSidecarServer({ port: 0 });
  try {
    await fn(sidecar);
  } finally {
    await sidecar.close();
  }
}

async function withTempHome(fn) {
  return withTempWorkspace(async ({ repo, home }) => {
    const savedCfg = process.env.BRAID_CONFIG_DIR;
    const savedHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repo, home });
    } finally {
      if (savedHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = savedHome;
      if (savedCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = savedCfg;
    }
  });
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// macOS FSEvents drops a single write made <1ms after `fs.watch()` on a new directory.
function repeatWrite(files, intervalMs = 100, content = '{}\n') {
  const write = () => {
    for (const file of files) {
      try {
        fs.writeFileSync(file, content);
      } catch {}
    }
  };
  write();
  const timer = setInterval(write, intervalMs);
  return () => clearInterval(timer);
}

function initGitCommit(repo) {
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
  spawnSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true });
  const commit = spawnSync('git', ['commit', '-m', 'init'], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(commit.status, 0, commit.stderr || 'git commit failed');
}

function parseSseFrame(raw) {
  const event = /^event: (.+)$/mu.exec(raw);
  const data = /^data: (.+)$/mu.exec(raw);
  if (!event) return null;
  return { event: event[1], data: JSON.parse(data ? data[1] : 'null') };
}

function createSseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(timeoutMs = 5000, predicate = () => true) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const frame = parseSseFrame(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          if (frame && predicate(frame)) return frame;
          idx = buffer.indexOf('\n\n');
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('SSE frame timeout');
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('SSE read timeout')), remaining)
          ),
        ]);
        if (chunk.done) throw new Error('SSE stream closed');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
  };
}

test('Sidecar host session wins for GET and POST without a workspace fallback', async () => {
  await withTempHome(async ({ repo, home }) => {
    const { trajDir, job } = writeLegacyTrajectory(home, repo);
    job.caller_host = 'agy';
    job.caller_session_id = 'host-session';
    fs.writeFileSync(path.join(trajDir, 'state.json'), JSON.stringify({ jobs: [job] }));
    const prev = process.env.ANTIGRAVITY_CONVERSATION_ID;
    try {
      process.env.ANTIGRAVITY_CONVERSATION_ID = 'host-session';
      await withSidecar(async ({ url }) => {
        const trajectoryId = path.basename(trajDir);
        const get = await fetch(
          `${url}/api/board?trajectoryId=${trajectoryId}&conversationId=client`
        );
        const post = await postJson(`${url}/api/ctl`, {
          action: 'list',
          trajectoryId,
          sessionId: 'client',
          conversationId: 'client',
        });
        for (const reply of [get, post]) {
          assert.equal(reply.status, 200);
          assert.equal((await reply.json()).jobs[0].caller_match, true);
        }
      });
    } finally {
      if (prev === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prev;
    }
  });
});

test('BUG-17 legacy trajectory serves detail/export/archive/delete', async () => {
  await withTempHome(async ({ repo, home }) => {
    const { trajDir } = writeLegacyTrajectory(home, repo);
    await withSidecar(async ({ url }) => {
      const q = `trajectoryId=legacy-hash-drift`;
      const board = await fetch(`${url}/api/board?${q}`).then((r) => r.json());
      assert.equal(board.ok, true);
      assert.deepEqual(
        board.jobs.map((job) => job.id),
        ['agy-legacy-1']
      );

      const detailRes = await fetch(`${url}/api/job?${q}&id=agy-legacy-1`);
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json();
      assert.equal(detail.ok, true);
      assert.equal(detail.job.id, 'agy-legacy-1');

      const exportRes = await fetch(`${url}/api/export-markdown?${q}&id=agy-legacy-1`);
      assert.equal(exportRes.status, 200);
      assert.match((await exportRes.json()).markdown, /Delegation debrief/u);

      const archiveRes = await postJson(`${url}/api/archive`, {
        trajectoryId: 'legacy-hash-drift',
        id: 'agy-legacy-1',
      });
      assert.equal(archiveRes.status, 200);
      const archived = JSON.parse(fs.readFileSync(path.join(trajDir, 'state.json'), 'utf8'));
      assert.ok(archived.jobs[0].archived_at, 'archive must write into the legacy dir');

      const deleteRes = await postJson(`${url}/api/delete`, {
        trajectoryId: 'legacy-hash-drift',
        id: 'agy-legacy-1',
      });
      assert.equal(deleteRes.status, 200);
      const after = JSON.parse(fs.readFileSync(path.join(trajDir, 'state.json'), 'utf8'));
      assert.deepEqual(after.jobs, []);
    });
  });
});

test('B9 legacy trajectory without root or cwd never adopts the daemon cwd', async () => {
  const savedCwd = process.cwd();
  const nonGit = fs.mkdtempSync(path.join(nonGitTempRoot(), 'braid-nongit-'));
  await withTempHome(async ({ repo, home }) => {
    const trajDir = path.join(home, 'trajectories', 'legacy-no-cwd');
    fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
    fs.writeFileSync(
      path.join(trajDir, 'state.json'),
      JSON.stringify({
        workspace_root: null,
        jobs: [
          {
            id: 'j1',
            target: 'codex',
            status: 'done',
            started_at: '2026-01-01T00:00:00.000Z',
            finished_at: '2026-01-01T00:01:00.000Z',
          },
        ],
        sessions: {},
      })
    );
    process.chdir(nonGit);
    try {
      await withSidecar(async ({ url }) => {
        const q = 'trajectoryId=legacy-no-cwd';
        const boardRes = await fetch(`${url}/api/board?${q}`);
        assert.equal(boardRes.status, 200);
        const board = await boardRes.json();
        assert.equal(board.ok, true);
        assert.deepEqual(
          board.jobs.map((job) => job.id),
          ['j1']
        );
        assert.equal(board.workspace, '');

        const detailRes = await fetch(`${url}/api/job?${q}&id=j1`);
        assert.equal(detailRes.status, 200);
        assert.equal((await detailRes.json()).job_id, 'j1');

        const exportRes = await fetch(`${url}/api/export-markdown?${q}&id=j1`);
        assert.equal(exportRes.status, 200);
        assert.match((await exportRes.json()).markdown, /Delegation debrief: j1/u);

        const archiveRes = await postJson(`${url}/api/archive`, {
          trajectoryId: 'legacy-no-cwd',
          id: 'j1',
        });
        assert.equal(archiveRes.status, 200);
        const deleteRes = await postJson(`${url}/api/delete`, {
          trajectoryId: 'legacy-no-cwd',
          id: 'j1',
        });
        assert.equal(deleteRes.status, 200);
        const after = JSON.parse(fs.readFileSync(path.join(trajDir, 'state.json'), 'utf8'));
        assert.deepEqual(after.jobs, []);
        // The daemon cwd must never get a trajectory dir created for it.
        assert.equal(fs.existsSync(workspaceTrajectoryDir(nonGit)), false);
        assert.equal(fs.existsSync(workspaceTrajectoryDir(repo)), false);
      });
    } finally {
      process.chdir(savedCwd);
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  });
});

test('W2-3 /api/events rejects an unknown trajectoryId with 404 instead of streaming', async () => {
  await withTempHome(async ({ repo }) => {
    await withSidecar(async ({ url }) => {
      const res = await fetch(`${url}/api/events?trajectoryId=does-not-exist`);
      assert.equal(res.status, 404);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.match(body.error, /trajectoryId/u);

      // A known trajectory streams on its own dir only.
      const trajDir = workspaceTrajectoryDir(repo);
      fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
      fs.writeFileSync(
        path.join(trajDir, 'state.json'),
        JSON.stringify({ workspace_root: repo, jobs: [], sessions: {} })
      );
      const abort = new AbortController();
      const stream = await fetch(
        `${url}/api/events?trajectoryId=${encodeURIComponent(path.basename(trajDir))}`,
        { signal: abort.signal }
      );
      try {
        assert.equal(stream.status, 200);
        assert.equal((await createSseReader(stream).next()).event, 'ready');
      } finally {
        abort.abort();
      }
    });
  });
});

test('W2-3 config:set rejects a missing value instead of persisting "undefined"', async () => {
  await withTempHome(async ({ home }) => {
    await withSidecar(async ({ url }) => {
      for (const payload of [
        { target: 'codex', key: 'model' },
        { target: 'codex', key: 'model', value: '' },
      ]) {
        const res = await postJson(`${url}/api/config`, payload);
        assert.equal(res.status, 400);
      }
      const cfgFile = path.join(home, 'config.json');
      const raw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
      assert.equal(raw.includes('undefined'), false);
    });
  });
});

function nonGitTempRoot() {
  const root = process.env.TEMP || process.env.TMPDIR || '/tmp';
  return root;
}

test('B4 deleting a watched trajectory releases the fs.watch handles first', async () => {
  await withTempHome(async ({ repo, home }) => {
    initGitCommit(repo);
    const wtPath = path.join(home, 'watched-worktree');
    const added = spawnSync('git', ['worktree', 'add', '-b', 'braid/watched', wtPath], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(added.status, 0, added.stderr || 'git worktree add failed');
    const sibling = fs.realpathSync.native(wtPath);
    const siblingTraj = workspaceTrajectoryDir(sibling);
    fs.mkdirSync(path.join(siblingTraj, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(siblingTraj, 'state.json'), '{"jobs":[],"sessions":{}}\n');
    // The active workspace's own trajectory must exist before the stream opens so the hub
    // really watches it (the refused-delete case below asserts the watcher comes back).
    const primaryTraj = workspaceTrajectoryDir(repo);
    fs.mkdirSync(path.join(primaryTraj, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(primaryTraj, 'state.json'), '{"jobs":[],"sessions":{}}\n');

    await withSidecar(async ({ url }) => {
      const abort = new AbortController();
      const stream = await fetch(`${url}/api/events?workspace=${encodeURIComponent(repo)}`, {
        signal: abort.signal,
      });
      assert.equal(stream.status, 200);
      const reader = createSseReader(stream);
      assert.equal((await reader.next()).event, 'ready');
      try {
        const delRes = await postJson(`${url}/api/trajectory/delete`, {
          trajectoryId: path.basename(siblingTraj),
          workspace: repo,
        });
        const body = await delRes.json();
        assert.equal(delRes.status, 200, JSON.stringify(body));
        assert.equal(body.deleted, true);
        assert.equal(fs.existsSync(siblingTraj), false);
        const frame = await reader.next(5000, (f) => f.data?.reason === 'trajectory:delete');
        assert.equal(frame.event, 'board_changed');

        // A refused delete must re-attach the watcher so the client keeps receiving events.
        const blocked = await postJson(`${url}/api/trajectory/delete`, {
          trajectoryId: path.basename(primaryTraj),
          workspace: repo,
        });
        assert.equal(blocked.status, 409);
        const stopWrite = repeatWrite([path.join(primaryTraj, 'state.json')], 100, '{"jobs":[]}\n');
        let live;
        try {
          live = await reader.next(5000, (f) => f.data?.file === 'state.json');
        } finally {
          stopWrite();
        }
        assert.equal(live.event, 'board_changed');
      } finally {
        abort.abort();
      }
    });
  });
});
