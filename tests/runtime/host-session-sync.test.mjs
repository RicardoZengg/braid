import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BUILTIN_CONFIG } from '../../src/config-defaults.mjs';
import { loadEffectiveConfig, patchGlobalConfig } from '../../src/config.mjs';
import {
  clearHostSessionSyncCache,
  createAgyDeletedProbe,
  createDshDeletedProbe,
  reconcileDeletedHostSessions,
} from '../../src/host-session-sync.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { clearRepoFamilyCaches } from '../../src/repo-family.mjs';
import { rmTree } from '../helpers/windows.mjs';

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.stderr || 'git init failed');
  return fs.realpathSync.native(dir);
}

// Parent workspace plus one nested child repo — the `gchgz-backend` shape the family resolver
// scans when a shell workspace holds independent Git repos.
async function withSyncEnv(fn) {
  const parent = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'braid-sync-parent-'))
  );
  const child = initRepo(path.join(parent, 'gchgz-backend'));
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'braid-sync-home-')));
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  clearRepoFamilyCaches();
  clearHostSessionSyncCache();
  try {
    await fn({ parent, child, home });
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    clearRepoFamilyCaches();
    clearHostSessionSyncCache();
    try {
      rmTree(parent);
      rmTree(home);
    } catch {}
  }
}

const nowIso = () => new Date().toISOString();

function makeJob(id, sessionId, extra = {}) {
  return {
    id,
    target: 'agy',
    status: 'done',
    started_at: nowIso(),
    finished_at: nowIso(),
    root_caller: { host: 'agy', session_id: sessionId, title_snapshot: 'Session' },
    ...extra,
  };
}

function writeJobs(workspace, jobs) {
  updateState((state) => {
    for (const job of jobs) {
      state.jobs.push(job);
      state.sessions[job.id] = { session_id: job.root_caller?.session_id || null };
    }
  }, workspace);
  clearRepoFamilyCaches();
}

function readState(workspace) {
  return JSON.parse(fs.readFileSync(path.join(workspaceStateDir(workspace), 'state.json'), 'utf8'));
}

const jobIds = (workspace) => readState(workspace).jobs.map((job) => job.id);

const jsonResponse = (status, body) => ({
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

test('agy: a deleted conversation drops its live, archived and nested-repo jobs', async () => {
  await withSyncEnv(async ({ parent, child }) => {
    const artifact = path.join(workspaceStateDir(parent), 'jobs', 'agy-dead-live.result.md');
    fs.writeFileSync(artifact, 'result body');
    fs.writeFileSync(`${artifact}.status.json`, '{"status":"done"}');

    writeJobs(parent, [
      makeJob('agy-dead-live', 'conv-gone', { result_file: artifact }),
      makeJob('agy-dead-arch', 'conv-gone', { archived_at: nowIso() }),
      makeJob('agy-alive', 'conv-alive'),
      makeJob('dsh-keep', 'conv-gone', {
        root_caller: { host: 'dsh', session_id: 'conv-gone' },
      }),
      makeJob('cli-keep', undefined, { root_caller: { host: 'cli' } }),
      makeJob('agy-running', 'conv-gone', { status: 'running', pid: process.pid }),
    ]);
    writeJobs(child, [
      makeJob('agy-child-dead', 'conv-gone'),
      makeJob('agy-child-alive', 'conv-alive'),
    ]);

    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted: async (id) => id === 'conv-gone',
    });

    assert.equal(res.ok, true);
    assert.deepEqual([...res.deleted].sort(), ['agy-child-dead', 'agy-dead-arch', 'agy-dead-live']);
    assert.deepEqual(res.sessions, ['conv-gone']);
    assert.deepEqual(jobIds(parent), ['agy-alive', 'dsh-keep', 'cli-keep', 'agy-running']);
    assert.deepEqual(jobIds(child), ['agy-child-alive']);
    assert.equal(fs.existsSync(artifact), false, 'job artifacts are unlinked with the record');
    assert.equal(fs.existsSync(`${artifact}.status.json`), false);
    const sessions = readState(parent).sessions;
    assert.equal(sessions['agy-dead-live'], undefined);
    assert.ok(sessions['agy-alive']);
  });
});

test('agy: a session that only exists in the archive API is never pruned', async () => {
  await withSyncEnv(async ({ parent }) => {
    writeJobs(parent, [makeJob('agy-archived-conv', 'conv-archived')]);
    const probeDeleted = createAgyDeletedProbe({
      lsAddr: '127.0.0.1:9',
      csrf: 'token',
      fetchImpl: async () => jsonResponse(200, { conversation: { id: 'conv-archived' } }),
    });

    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted,
    });

    assert.deepEqual(res.deleted, []);
    assert.deepEqual(jobIds(parent), ['agy-archived-conv']);
  });
});

test('agy probe: only 404 + not_found proves deletion, every other answer keeps jobs', async () => {
  const makeProbe = (impl) =>
    createAgyDeletedProbe({ lsAddr: '127.0.0.1:9', csrf: 'token', fetchImpl: impl });
  const notFound = makeProbe(async () => jsonResponse(404, { code: 'not_found' }));
  assert.equal(await notFound('conv-1'), true);
  const textNotFound = makeProbe(async () => jsonResponse(404, 'conversation not_found'));
  assert.equal(await textNotFound('conv-1'), true);

  for (const impl of [
    async () => jsonResponse(404, { code: 'internal' }),
    async () => jsonResponse(200, { conversation: { id: 'conv-1' } }),
    async () => jsonResponse(500, { code: 'not_found' }),
    async () => jsonResponse(401, { error: 'unauthorized' }),
    async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    },
  ]) {
    assert.equal(await makeProbe(impl)('conv-1'), false);
  }

  let called = 0;
  const unconfigured = createAgyDeletedProbe({
    lsAddr: '',
    csrf: 'token',
    fetchImpl: async () => {
      called += 1;
      return jsonResponse(404, { code: 'not_found' });
    },
  });
  assert.equal(await unconfigured('conv-1'), false);
  assert.equal(called, 0, 'without the LS address/config the probe never touches the network');
});

test('agy probe: the GetConversation request carries the CSRF contract', async () => {
  let seen = null;
  const probe = createAgyDeletedProbe({
    lsAddr: '127.0.0.1:9',
    csrf: 'secret',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return jsonResponse(404, { code: 'not_found' });
    },
  });
  assert.equal(await probe('conv-42'), true);
  assert.equal(seen.url, 'http://127.0.0.1:9/product.v1.ConversationService/GetConversation');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['x-antigravity-csrf-token'], 'secret');
  assert.equal(seen.init.headers['Connect-Protocol-Version'], '1');
  assert.deepEqual(JSON.parse(seen.init.body), { conversationId: 'conv-42' });
});

test('agy: a failing or missing probe never deletes anything', async () => {
  await withSyncEnv(async ({ parent }) => {
    writeJobs(parent, [makeJob('agy-keep', 'conv-unknown')]);
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted: createAgyDeletedProbe({
        lsAddr: '127.0.0.1:9',
        csrf: 'token',
        fetchImpl: async () => jsonResponse(503, { error: 'unavailable' }),
      }),
    });
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(jobIds(parent), ['agy-keep']);
  });
});

test('agy: a session whose jobs all run is left untouched', async () => {
  await withSyncEnv(async ({ parent }) => {
    writeJobs(parent, [
      makeJob('agy-running-1', 'conv-busy', { status: 'running', pid: process.pid }),
      makeJob('agy-running-2', 'conv-busy', { status: 'running', pid: process.pid }),
    ]);
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted: async () => true,
    });
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(jobIds(parent), ['agy-running-1', 'agy-running-2']);
  });
});

test('pruneDeletedHostSessions: false skips the sweep entirely', async () => {
  await withSyncEnv(async ({ parent, home }) => {
    writeJobs(parent, [makeJob('agy-dead', 'conv-gone')]);
    fs.writeFileSync(
      path.join(home, 'config.json'),
      `${JSON.stringify({ pruneDeletedHostSessions: false })}\n`
    );
    let probed = 0;
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted: async () => {
        probed += 1;
        return true;
      },
    });
    assert.equal(res.skipped, true);
    assert.deepEqual(res.deleted, []);
    assert.equal(probed, 0);
    assert.deepEqual(jobIds(parent), ['agy-dead']);
  });
});

test('a corrupt global config is never read as "pruning is allowed"', async () => {
  await withSyncEnv(async ({ parent, home }) => {
    writeJobs(parent, [makeJob('agy-global-dead', 'conv-gone')]);
    // `loadEffectiveConfig` skips an unparsable global layer and falls back to the default `true`.
    fs.writeFileSync(path.join(home, 'config.json'), '{ "pruneDeletedHostSessions": ');
    let probed = 0;
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted: async () => {
        probed += 1;
        return true;
      },
    });
    assert.equal(res.skipped, true);
    assert.deepEqual(res.deleted, []);
    assert.equal(probed, 0);
    assert.deepEqual(jobIds(parent), ['agy-global-dead']);
  });
});

test('allWorkspaces: a repo that opted out keeps its live and archived sessions', async () => {
  await withSyncEnv(async ({ parent, child }) => {
    // Two independent repos sharing one deleted conversation: only the opted-in one may be swept.
    writeJobs(parent, [makeJob('agy-a-dead', 'conv-gone'), makeJob('agy-a-alive', 'conv-alive')]);
    writeJobs(child, [
      makeJob('agy-b-dead', 'conv-gone'),
      makeJob('agy-b-arch', 'conv-gone', { archived_at: nowIso() }),
      makeJob('agy-b-alive', 'conv-alive'),
    ]);
    fs.mkdirSync(path.join(child, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(child, '.braid', 'config.json'),
      `${JSON.stringify({ pruneDeletedHostSessions: false })}\n`
    );

    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      allWorkspaces: true,
      probeDeleted: async (id) => id === 'conv-gone',
      minIntervalMs: 0,
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.deleted, ['agy-a-dead']);
    assert.deepEqual(jobIds(parent), ['agy-a-alive']);
    assert.deepEqual(jobIds(child), ['agy-b-dead', 'agy-b-arch', 'agy-b-alive']);
  });
});

test('allWorkspaces: a corrupt config or an unknown workspace is never swept', async () => {
  await withSyncEnv(async ({ parent, child, home }) => {
    writeJobs(parent, [makeJob('agy-a-dead', 'conv-a-gone')]);
    writeJobs(child, [
      makeJob('agy-b-live', 'conv-b-gone'),
      makeJob('agy-b-arch', 'conv-b-gone', { archived_at: nowIso() }),
    ]);
    fs.mkdirSync(path.join(child, '.braid'), { recursive: true });
    fs.writeFileSync(path.join(child, '.braid', 'config.json'), '{ "pruneDeletedHostSessions": ');
    // A trajectory whose workspace_root cannot be resolved: unknown origin means "keep".
    const orphanDir = path.join(home, 'trajectories', 'legacy-orphan');
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanState = { jobs: [makeJob('agy-orphan', 'conv-orphan-gone')], sessions: {} };
    fs.writeFileSync(path.join(orphanDir, 'state.json'), JSON.stringify(orphanState, null, 2));

    const probed = [];
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      allWorkspaces: true,
      probeDeleted: async (id) => {
        probed.push(id);
        return true;
      },
      minIntervalMs: 0,
    });

    assert.deepEqual(probed, ['conv-a-gone'], 'only the opted-in workspace is probed');
    assert.deepEqual(res.deleted, ['agy-a-dead']);
    assert.deepEqual(jobIds(child), ['agy-b-live', 'agy-b-arch']);
    const orphan = JSON.parse(fs.readFileSync(path.join(orphanDir, 'state.json'), 'utf8'));
    assert.deepEqual(
      orphan.jobs.map((job) => job.id),
      ['agy-orphan']
    );
  });
});

test('an offline workspace directory is never swept, even by a global scan', async () => {
  await withSyncEnv(async ({ parent }) => {
    // The workspace opted out, then went offline: its `.braid/config.json` is unreachable, so the
    // missing directory must read as "keep" instead of falling back to the default "prune".
    const offline = path.join(parent, 'offline-ws');
    fs.mkdirSync(path.join(offline, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(offline, '.braid', 'config.json'),
      `${JSON.stringify({ pruneDeletedHostSessions: false })}\n`
    );
    writeJobs(offline, [makeJob('agy-offline-dead', 'conv-gone')]);
    rmTree(offline);

    const probed = [];
    const res = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      allWorkspaces: true,
      probeDeleted: async (id) => {
        probed.push(id);
        return true;
      },
      minIntervalMs: 0,
    });

    assert.deepEqual(probed, [], 'an unreachable workspace is never probed');
    assert.deepEqual(res.deleted, []);
    assert.deepEqual(jobIds(offline), ['agy-offline-dead'], 'its trajectory is kept intact');
  });
});

test('dsh probe: empty stat or ENOENT on a trustworthy store counts as deleted', async () => {
  const ctxFor = (persistence, liveIds = ['other-session']) =>
    (() => {
      const sessions = new Map(liveIds.map((id) => [id, { id }]));
      return {
        get: (name) =>
          name === 'sessions' ? sessions : name === 'sessionPersistence' ? persistence : undefined,
      };
    })();

  assert.equal(await createDshDeletedProbe(ctxFor({ stat: async () => null }))('gone'), true);
  assert.equal(
    await createDshDeletedProbe(
      ctxFor({
        stat: async () => {
          throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        },
      })
    )('gone'),
    true
  );
  assert.equal(
    await createDshDeletedProbe(ctxFor({ stat: async () => ({ header: { id: 'gone' } }) }))('gone'),
    false,
    'a stored record means the session still exists'
  );
  assert.equal(
    await createDshDeletedProbe(
      ctxFor({
        stat: async () => {
          throw new Error('disk exploded');
        },
      })
    )('gone'),
    false,
    'an unknown failure is never proof of deletion'
  );
  assert.equal(
    await createDshDeletedProbe(ctxFor({ stat: async () => null }, ['gone']))('gone'),
    false,
    'a live session is alive even when persistence cannot see it'
  );
  assert.equal(await createDshDeletedProbe(ctxFor({}))('gone'), false, 'no stat means no verdict');
  assert.equal(
    await createDshDeletedProbe({
      get: (name) =>
        name === 'sessionPersistence' ? { stat: async () => null } : new Map([[1, 2]]),
    })('gone'),
    true,
    'a populated live registry makes an empty stat trustworthy'
  );
});

test('dsh: reconcile only sweeps dsh conversations', async () => {
  await withSyncEnv(async ({ parent }) => {
    writeJobs(parent, [
      makeJob('dsh-dead', 'dsh-gone', { root_caller: { host: 'dsh', session_id: 'dsh-gone' } }),
      makeJob('dsh-alive', 'dsh-alive-1', {
        root_caller: { host: 'dsh', session_id: 'dsh-alive-1' },
      }),
      makeJob('agy-keep', 'dsh-gone'),
    ]);
    const sessions = new Map([['dsh-alive-1', { id: 'dsh-alive-1' }]]);
    const connCtx = {
      get: (name) =>
        name === 'sessions'
          ? sessions
          : name === 'sessionPersistence'
            ? { stat: async (id) => (id === 'dsh-gone' ? null : { header: { id } }) }
            : undefined,
    };

    const res = await reconcileDeletedHostSessions({
      host: 'dsh',
      workspace: parent,
      liveSessionIds: sessions,
      probeDeleted: createDshDeletedProbe(connCtx),
    });

    assert.deepEqual(res.deleted, ['dsh-dead']);
    assert.deepEqual(jobIds(parent), ['dsh-alive', 'agy-keep']);
  });
});

test('reconcile probes at most eight unknown sessions per scan and rotates the tail', async () => {
  await withSyncEnv(async ({ parent }) => {
    const jobs = Array.from({ length: 10 }, (_, i) => makeJob(`j-${i}`, `conv-${i}`));
    writeJobs(parent, jobs);
    const probed = [];
    const probeDeleted = async (id) => {
      probed.push(id);
      return false;
    };

    const first = await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted,
      minIntervalMs: 0,
      nowMs: Date.now(),
    });
    assert.equal(first.deleted.length, 0);
    assert.equal(probed.length, 8, 'the first scan is bounded to eight probes');

    await reconcileDeletedHostSessions({
      host: 'agy',
      workspace: parent,
      probeDeleted,
      minIntervalMs: 0,
      nowMs: Date.now(),
    });
    assert.deepEqual(
      [...new Set(probed)].sort(),
      jobs.map((job) => job.root_caller.session_id).sort()
    );
  });
});

test('config: pruneDeletedHostSessions defaults to true and is patch-validated', async () => {
  await withSyncEnv(async ({ parent }) => {
    assert.equal(BUILTIN_CONFIG.pruneDeletedHostSessions, true);
    assert.equal(
      loadEffectiveConfig({ workspaceRoot: parent }).config.pruneDeletedHostSessions,
      true
    );

    patchGlobalConfig({ pruneDeletedHostSessions: false });
    const off = loadEffectiveConfig({ workspaceRoot: parent });
    assert.equal(off.config.pruneDeletedHostSessions, false);
    assert.equal(off.overrides.pruneDeletedHostSessions.scope, 'global');

    patchGlobalConfig({ pruneDeletedHostSessions: null });
    assert.equal(
      loadEffectiveConfig({ workspaceRoot: parent }).config.pruneDeletedHostSessions,
      true
    );

    for (const bad of ['yes', 1, 0, {}, []]) {
      assert.throws(
        () => patchGlobalConfig({ pruneDeletedHostSessions: bad }),
        /invalid pruneDeletedHostSessions \(expected boolean\)/u
      );
    }
  });
});
