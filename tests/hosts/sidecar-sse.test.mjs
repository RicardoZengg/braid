import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { registerRepoTrajectory } from '../../src/repo-family.mjs';
import { createSidecarSseHub } from '../../src/sidecar/sse.mjs';
import { withTempWorkspaces } from '../helpers/sidebar.mjs';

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

function addSiblingWorktree(repo, home) {
  const wtPath = path.join(home, 'sibling-worktree');
  const added = spawnSync('git', ['worktree', 'add', '-b', 'braid/sse-sibling', wtPath], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(added.status, 0, added.stderr || 'git worktree add failed');
  return fs.realpathSync.native(wtPath);
}

function parseSseFrame(raw) {
  const event = /^event: (.+)$/mu.exec(raw);
  const data = /^data: (.+)$/mu.exec(raw);
  if (!event) return null;
  return { event: event[1], data: JSON.parse(data ? data[1] : 'null') };
}

// macOS FSEvents drops a single write made <1ms after `fs.watch()` on a new directory, so keep
// rewriting until the frame lands instead of asserting on one shot.
function repeatWrite(files, intervalMs = 100) {
  const write = () => {
    for (const file of files) {
      try {
        fs.writeFileSync(file, '{}\n');
      } catch {}
    }
  };
  write();
  const timer = setInterval(write, intervalMs);
  return () => clearInterval(timer);
}

function createFakeSseClient() {
  const req = new EventEmitter();
  const waiters = new Set();
  let buffer = '';
  let statusCode = 0;
  const flush = () => {
    for (const waiter of [...waiters]) waiter();
  };
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(status) {
      statusCode = status;
    },
    write(chunk) {
      buffer += chunk;
      flush();
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
  };
  function next(timeoutMs = 5000, predicate = () => true) {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        let idx = buffer.indexOf('\n\n');
        while (idx >= 0) {
          const frame = parseSseFrame(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          if (frame && predicate(frame)) {
            clearTimeout(timer);
            waiters.delete(attempt);
            resolve(frame);
            return;
          }
          idx = buffer.indexOf('\n\n');
        }
      };
      const timer = setTimeout(() => {
        waiters.delete(attempt);
        reject(new Error('SSE frame timeout'));
      }, timeoutMs);
      waiters.add(attempt);
      attempt();
    });
  }
  return {
    req,
    res,
    status: () => statusCode,
    next,
    disconnect: () => req.emit('close'),
  };
}

test('sidecar SSE watches repo-family sibling worktree jobs and extracts jobId', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    initGitCommit(repo);
    fs.mkdirSync(path.join(workspaceTrajectoryDir(repo), 'jobs'), { recursive: true });
    const sibling = addSiblingWorktree(repo, home);
    const siblingJobs = path.join(workspaceTrajectoryDir(sibling), 'jobs');
    fs.mkdirSync(siblingJobs, { recursive: true });
    assert.ok(registerRepoTrajectory(sibling), 'sibling worktree should register in repo-index');

    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const client = createFakeSseClient();
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      assert.equal(client.status(), 200);
      assert.equal((await client.next()).event, 'ready');
      // primary + sibling trajectory dirs, each with its `jobs/` subdir.
      assert.ok(hub.watcherCount() >= 4, `expected family watchers, got ${hub.watcherCount()}`);

      const stopWrite = repeatWrite([path.join(siblingJobs, 'codex-wt123.events.jsonl')]);
      let frame;
      try {
        frame = await client.next(5000, (f) => f.data?.jobId === 'codex-wt123');
      } finally {
        stopWrite();
      }
      assert.equal(frame.event, 'board_changed');
      assert.equal(frame.data.file, 'codex-wt123.events.jsonl');
      assert.equal(frame.data.timelineOnly, true);
      assert.equal(frame.data.type, 'board_changed');
      assert.equal(typeof frame.data.ts, 'number');
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE coalesces concurrent job writes into one frame with jobIds', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    initGitCommit(repo);
    const jobs = path.join(workspaceTrajectoryDir(repo), 'jobs');
    fs.mkdirSync(jobs, { recursive: true });

    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 60 });
    const client = createFakeSseClient();
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      await client.next();

      const stopWrite = repeatWrite([
        path.join(jobs, 'agy-a1.events.jsonl'),
        path.join(jobs, 'agy-b2.events.jsonl'),
      ]);
      let frame;
      try {
        frame = await client.next(
          5000,
          (f) => Array.isArray(f.data?.jobIds) && f.data.jobIds.length === 2 && f.data.timelineOnly
        );
      } finally {
        stopWrite();
      }
      assert.deepEqual([...frame.data.jobIds].sort(), ['agy-a1', 'agy-b2']);
      assert.equal(frame.data.timelineOnly, true);
      assert.equal(frame.data.jobId, undefined, 'multi-job frames must not fake a single jobId');
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE flushes a continuous write stream within the max-wait cap', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    initGitCommit(repo);
    const jobs = path.join(workspaceTrajectoryDir(repo), 'jobs');
    fs.mkdirSync(jobs, { recursive: true });

    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 5000 });
    const client = createFakeSseClient();
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      await client.next();

      const started = Date.now();
      for (let i = 0; i < 15; i += 1) {
        fs.writeFileSync(path.join(jobs, 'agy-hot.events.jsonl'), `${i}\n`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      const frame = await client.next(3000, (f) => f.data?.jobId === 'agy-hot');
      assert.equal(frame.event, 'board_changed');
      assert.ok(Date.now() - started < 1500, 'continuous writes must not starve the debounce');
    } finally {
      hub.close();
    }
  });
});

test('BUG-18 trajectory:delete broadcast only reaches the affected repo family', async () => {
  await withTempWorkspaces(2, async ({ repos: [repoA, repoB] }) => {
    initGitCommit(repoA);
    initGitCommit(repoB);
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const clientA = createFakeSseClient();
    const clientB = createFakeSseClient();
    try {
      hub.handleRequest(clientA.req, clientA.res, { workspace: repoA });
      hub.handleRequest(clientB.req, clientB.res, { workspace: repoB });
      await clientA.next();
      await clientB.next();

      const dirKeys = hub.resolveFamilyDirKeys(repoA);
      assert.ok(dirKeys.length > 0, 'repo A must have family dir keys');
      hub.notifyTrajectoriesChanged('trajectory:delete', { dirKeys });

      const frame = await clientA.next(5000, (f) => f.data?.reason === 'trajectory:delete');
      assert.equal(frame.event, 'board_changed');
      await assert.rejects(
        clientB.next(400),
        /SSE frame timeout/u,
        'repo B must not receive repo A trajectory changes'
      );
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE picks up new sibling worktrees and reference-counts watchers', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo], home }) => {
    initGitCommit(repo);
    fs.mkdirSync(path.join(workspaceTrajectoryDir(repo), 'jobs'), { recursive: true });
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const first = createFakeSseClient();
    const second = createFakeSseClient();
    try {
      hub.handleRequest(first.req, first.res, { workspace: repo });
      hub.handleRequest(second.req, second.res, { workspace: repo });
      await first.next();
      await second.next();
      const baseline = hub.watcherCount();
      assert.ok(baseline >= 2, `expected primary watchers, got ${baseline}`);

      // A sibling worktree created AFTER the clients connected is discovered via repo-index.
      const sibling = addSiblingWorktree(repo, home);
      const siblingJobs = path.join(workspaceTrajectoryDir(sibling), 'jobs');
      fs.mkdirSync(siblingJobs, { recursive: true });
      assert.ok(registerRepoTrajectory(sibling));

      const jobFile = path.join(siblingJobs, 'flow-xyz789.progress.json');
      const both = Promise.all([
        first.next(10_000, (f) => f.data?.jobId === 'flow-xyz789'),
        second.next(10_000, (f) => f.data?.jobId === 'flow-xyz789'),
      ]);
      const writer = setInterval(() => {
        try {
          if (hub.watcherCount() <= baseline) registerRepoTrajectory(sibling);
          fs.writeFileSync(jobFile, '{}\n');
        } catch {}
      }, 100);
      try {
        const [firstFrame, secondFrame] = await both;
        assert.equal(firstFrame.data.jobId, 'flow-xyz789');
        assert.equal(secondFrame.data.jobId, 'flow-xyz789');
      } finally {
        clearInterval(writer);
      }
      assert.ok(hub.watcherCount() > baseline, 'sibling watchers must be added after connect');

      // Disconnecting one of two clients keeps the shared watchers alive.
      first.disconnect();
      assert.equal(hub.clientCount(), 1);
      const watching = hub.watcherCount();
      const stopAlive = repeatWrite([jobFile]);
      let alive;
      try {
        alive = await second.next(5000, (f) => f.data?.jobId === 'flow-xyz789');
      } finally {
        stopAlive();
      }
      assert.equal(alive.event, 'board_changed');
      assert.equal(hub.watcherCount(), watching);

      // Disconnecting the last client releases every directory watcher.
      second.disconnect();
      assert.equal(hub.clientCount(), 0);
      assert.equal(hub.watcherCount(), 0);
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE releaseDirWatcher closes dir and jobs handles immediately', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const client = createFakeSseClient();
    const trajDir = workspaceTrajectoryDir(repo);
    fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      await client.next();
      assert.equal(fs.existsSync(path.join(trajDir, 'jobs')), true);
      const before = hub.watcherCount();
      assert.ok(before >= 2);

      hub.releaseDirWatcher(trajDir);
      assert.equal(hub.watcherCount(), before - 2);
      assert.doesNotThrow(() =>
        fs.rmSync(trajDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      );
      assert.equal(fs.existsSync(trajDir), false);
      // Releasing a watched directory must not drop the still-connected client.
      assert.equal(hub.clientCount(), 1);
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE evicts duplicate clientId and oldest client to avoid pool deadlock', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    const hub = createSidecarSseHub({ maxClients: 2, evictOldest: true, heartbeatMs: 60_000 });
    const a1 = createFakeSseClient();
    const a2 = createFakeSseClient();
    const b1 = createFakeSseClient();
    const c1 = createFakeSseClient();
    try {
      hub.handleRequest(a1.req, a1.res, { workspace: repo, clientId: 'tab-a' });
      assert.equal(hub.clientCount(), 1);
      assert.equal(a1.res.writableEnded, false);

      // Reconnecting with the same clientId immediately ends the prior stream.
      hub.handleRequest(a2.req, a2.res, { workspace: repo, clientId: 'tab-a' });
      assert.equal(a1.res.writableEnded, true);
      assert.equal(a2.res.writableEnded, false);
      assert.equal(hub.clientCount(), 1);

      hub.handleRequest(b1.req, b1.res, { workspace: repo, clientId: 'tab-b' });
      assert.equal(hub.clientCount(), 2);

      // Exceeding maxClients with evictOldest closes the oldest stream instead of leaking sockets.
      hub.handleRequest(c1.req, c1.res, { workspace: repo, clientId: 'tab-c' });
      assert.equal(a2.res.writableEnded, true);
      assert.equal(b1.res.writableEnded, false);
      assert.equal(c1.res.writableEnded, false);
      assert.equal(hub.clientCount(), 2);
    } finally {
      hub.close();
    }
  });
});

test('W2-1 sidecar SSE watches the trajectories parent for a first-job dir', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    initGitCommit(repo);
    const trajDir = workspaceTrajectoryDir(repo);
    assert.equal(fs.existsSync(trajDir), false, 'precondition: no trajectory dir yet');
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const client = createFakeSseClient();
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      assert.equal((await client.next()).event, 'ready');
      assert.equal(hub.watcherCount(), 0, 'nothing is watchable before the dir exists');

      const jobs = path.join(trajDir, 'jobs');
      fs.mkdirSync(jobs, { recursive: true });
      const stopWrite = repeatWrite([path.join(jobs, 'agy-first.events.jsonl')]);
      let frame;
      try {
        frame = await client.next(10_000, (f) => f.event === 'board_changed');
      } finally {
        stopWrite();
      }
      assert.equal(frame.event, 'board_changed');
      assert.ok(hub.watcherCount() >= 2, 'dir + jobs watchers must attach after creation');
    } finally {
      hub.close();
    }
  });
});

test('W2-5 sidecar SSE tells a different view it was evicted before closing it', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    const hub = createSidecarSseHub({ maxClients: 2, evictOldest: true, heartbeatMs: 60_000 });
    const a1 = createFakeSseClient();
    const b1 = createFakeSseClient();
    const c1 = createFakeSseClient();
    try {
      hub.handleRequest(a1.req, a1.res, { workspace: repo, clientId: 'tab-a' });
      hub.handleRequest(b1.req, b1.res, { workspace: repo, clientId: 'tab-b' });
      await a1.next();
      await b1.next();

      hub.handleRequest(c1.req, c1.res, { workspace: repo, clientId: 'tab-c' });
      const frame = await a1.next(2000, (f) => f.event === 'evicted');
      assert.equal(frame.event, 'evicted');
      assert.equal(frame.data.reason, 'max_clients');
      assert.equal(typeof frame.data.ts, 'number');
      assert.equal(a1.res.writableEnded, true);
      assert.equal(hub.clientCount(), 2);
    } finally {
      hub.close();
    }
  });
});

test('sidecar SSE releaseDirWatcher suppresses re-attach until restored or recreated', async () => {
  await withTempWorkspaces(1, async ({ repos: [repo] }) => {
    const hub = createSidecarSseHub({ heartbeatMs: 60_000, debounceMs: 20 });
    const client = createFakeSseClient();
    const trajDir = workspaceTrajectoryDir(repo);
    const jobsDir = path.join(trajDir, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    try {
      hub.handleRequest(client.req, client.res, { workspace: repo });
      await client.next();
      const before = hub.watcherCount();
      assert.ok(before >= 2);

      // While the original dir still exists on disk, pending-dir polling must not re-open handles.
      hub.releaseDirWatcher(trajDir);
      assert.equal(hub.watcherCount(), before - 2);
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.equal(hub.watcherCount(), before - 2, 'released dir must stay unwatched while intact');

      // Explicit restore (refused deletion) re-attaches immediately.
      hub.ensureDirWatchers(trajDir);
      assert.equal(hub.watcherCount(), before);

      // Delete + synchronous recreate replaces dir identity, so polling auto-reattaches.
      hub.releaseDirWatcher(trajDir);
      assert.equal(hub.watcherCount(), before - 2);
      fs.rmSync(trajDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.mkdirSync(jobsDir, { recursive: true });
      const frame = await client.next(3000, (f) => f.event === 'board_changed');
      assert.equal(frame.event, 'board_changed');
      assert.ok(hub.watcherCount() >= 2, 'recreated dir must re-attach watchers automatically');
    } finally {
      hub.close();
    }
  });
});
