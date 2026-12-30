import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  computeBoardEtag,
  readJsonCached,
  STALE_BUSY_THRESHOLD_MS,
  summarizeCallbackReceipts,
} from '../../src/board-cache.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { executeControlAction } from '../../src/control-actions.mjs';
import { archiveWorkspaceJobs, deleteWorkspaceJobs } from '../../src/job-manage.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { createWorkerProbe } from '../../src/process-tree.mjs';
import {
  clearRepoFamilyCaches,
  gitCommonDir,
  listRepoWorktreeRoots,
} from '../../src/repo-family.mjs';
import { startSidecarServer } from '../../src/sidecar/server.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { buildJobArtifactPaths } from '../../src/worker-shared.mjs';
import { SRC_DIR } from '../helpers/paths.mjs';
import { withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';
import { buildChildEnv, rmTree } from '../helpers/windows.mjs';

const HEAVY_DETAIL_KEYS = [
  'prompt',
  'envelope',
  'result_text',
  'log_tail',
  'diagnostics',
  'thread_turns',
  'workspace_delta',
  'workflow_approval_evidence',
];

// Watches a repo, deletes it, and must reach natural process exit: a live fs.watch handle on a
// deleted dir hangs Windows at exit. It never calls clearRepoFamilyCaches() on purpose.
const WATCH_EXIT_SCRIPT = `
import fs from 'node:fs';
const { resolveFamilyTrajectories } = await import(
  ${JSON.stringify(pathToFileURL(path.join(SRC_DIR, 'repo-family.mjs')).href)}
);
const repo = process.argv[2];
const entries = resolveFamilyTrajectories(repo);
fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
await new Promise((resolve) => setTimeout(resolve, 400));
process.stdout.write('watched ' + entries.length);
`;

function runGit(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

function commitInitialRepo(repo) {
  runGit(['config', 'user.email', 'test@braid.local'], repo);
  runGit(['config', 'user.name', 'Braid Test'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  runGit(['add', 'README.md'], repo);
  runGit(['commit', '-q', '-m', 'init'], repo);
}

// A synthetic job is enough here: the incremental contract only depends on the stored file paths.
function writeJobFixture(repo, { id, status, pid, startedAt, lastEventAt = startedAt }) {
  const jobsDir = path.join(workspaceTrajectoryDir(repo), 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const files = {
    events: path.join(jobsDir, `${id}.events.jsonl`),
    progress: path.join(jobsDir, `${id}.progress.json`),
    result: path.join(jobsDir, `${id}.result.md`),
    spec: path.join(jobsDir, `${id}.spec.json`),
    log: path.join(jobsDir, `${id}.log`),
  };
  fs.writeFileSync(files.events, '{"type":"text","text":"one"}\n{"type":"text","text":"two"}\n');
  fs.writeFileSync(
    files.progress,
    JSON.stringify({
      phase: 'edit',
      total_tool_calls: 2,
      latest_text: 'working',
      last_event_at: lastEventAt,
      touched_files: ['src/a.mjs'],
    })
  );
  fs.writeFileSync(files.result, 'RESULT BODY\n');
  fs.writeFileSync(
    files.spec,
    JSON.stringify({ prompt: 'SECRET PROMPT TEXT', envelope: 'SECRET ENVELOPE' })
  );
  fs.writeFileSync(files.log, 'log line\n');
  updateState((state) => {
    state.jobs.push({
      id,
      target: 'agy',
      status,
      pid,
      cwd: repo,
      started_at: startedAt,
      finished_at: status === 'running' ? null : new Date().toISOString(),
      events_file: files.events,
      progress_file: files.progress,
      result_file: files.result,
      spec_file: files.spec,
      log_file: files.log,
    });
  }, repo);
  return files;
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

test('readBoardJobDetail incremental mode sends only the appended timeline entries', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const files = writeJobFixture(repo, {
      id: 'agy-inc-001',
      status: 'running',
      pid: process.pid,
      startedAt,
    });

    const full = readBoardJobDetail(repo, 'agy-inc-001');
    assert.equal(full.ok, true);
    assert.equal(full.incremental, undefined);
    assert.equal(full.timeline.items.length, 2);
    assert.equal(full.prompt, 'SECRET PROMPT TEXT');
    const offset = full.timeline.byte_offset;
    assert.ok(offset > 0);

    fs.appendFileSync(files.events, '{"type":"text","text":"three"}\n');
    const inc = readBoardJobDetail(repo, 'agy-inc-001', {
      sinceOffset: offset,
      timelineOnly: true,
    });
    assert.equal(inc.incremental, true);
    assert.equal(inc.full_refresh_required, false);
    assert.deepEqual(
      inc.timeline.items.map((item) => item.text),
      ['three']
    );
    assert.ok(inc.timeline.byte_offset > offset);
    assert.equal(inc.job.status, 'running');
    assert.equal(typeof inc.job.elapsed_ms, 'number');
    assert.equal(inc.progress.phase, 'edit');
    assert.equal(inc.progress.total_tool_calls, 2);
    assert.equal('activities' in inc.progress, false, 'incremental progress stays compact');
    for (const key of HEAVY_DETAIL_KEYS) {
      assert.equal(key in inc, false, `incremental payload must not carry "${key}"`);
    }

    // `timelineOnly` without an offset still serves the cached full timeline.
    const whole = readBoardJobDetail(repo, 'agy-inc-001', { timelineOnly: true });
    assert.equal(whole.incremental, true);
    assert.equal(whole.timeline.items.length, 3);

    // A shrunk/rotated events file asks the client for one full snapshot.
    fs.writeFileSync(files.events, '');
    const shrunk = readBoardJobDetail(repo, 'agy-inc-001', {
      sinceOffset: inc.timeline.byte_offset,
    });
    assert.equal(shrunk.full_refresh_required, true);

    // A settled job does too, so the client stops polling incrementally.
    updateState((state) => {
      state.jobs[0].status = 'done';
    }, repo);
    const settled = readBoardJobDetail(repo, 'agy-inc-001', { sinceOffset: 0, timelineOnly: true });
    assert.equal(settled.full_refresh_required, true);
    assert.equal(settled.job.status, 'done');
  });
});

test('sidecar /api/job forwards sinceOffset + timelineOnly as an incremental detail', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const files = writeJobFixture(repo, {
      id: 'agy-http-inc',
      status: 'running',
      pid: process.pid,
      startedAt,
    });
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'test-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      const first = await fetch(`${sidecar.url}/api/job?id=agy-http-inc&timelineOnly=1`);
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.equal(firstBody.incremental, true);
      assert.equal(firstBody.timeline.items.length, 2);
      const offset = firstBody.timeline.byte_offset;

      fs.appendFileSync(files.events, '{"type":"text","text":"three"}\n');
      const delta = await fetch(
        `${sidecar.url}/api/job?id=agy-http-inc&sinceOffset=${offset}&timelineOnly=1`
      );
      assert.equal(delta.status, 200);
      const deltaBody = await delta.json();
      assert.equal(deltaBody.incremental, true);
      assert.deepEqual(
        deltaBody.timeline.items.map((item) => item.text),
        ['three']
      );
      assert.equal('result_text' in deltaBody, false);

      const plain = await fetch(`${sidecar.url}/api/job?id=agy-http-inc`);
      const plainBody = await plain.json();
      assert.equal(plainBody.incremental, undefined);
      assert.equal(plainBody.prompt, 'SECRET PROMPT TEXT');
    } finally {
      await sidecar.close();
    }
  });
});

test('sidecar /api/board emits ETag and answers a matching If-None-Match with 304', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-board-etag',
      status: 'done',
      pid: null,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const sidecar = await startSidecarServer({
      port: 0,
      token: 'test-tok',
      workspaceFallback: repo,
      quiet: true,
    });
    try {
      const wsParam = encodeURIComponent(pathToFileURL(repo).href);
      const boardUrl = `${sidecar.url}/api/board?workspace=${wsParam}&conversationId=agy-etag`;
      const board = await fetch(boardUrl);
      assert.equal(board.status, 200);
      assert.equal(board.headers.get('cache-control'), 'no-store');
      const etag = board.headers.get('etag');
      assert.match(etag, /^"[0-9a-f]{16}"$/u);
      const body = await board.json();
      assert.equal(etag, `"${body.etag}"`);

      const revalidated = await fetch(boardUrl, { headers: { 'If-None-Match': etag } });
      assert.equal(revalidated.status, 304);
      assert.equal(revalidated.headers.get('etag'), etag);
      assert.equal(await revalidated.text(), '');

      const weak = await fetch(boardUrl, { headers: { 'If-None-Match': `W/${etag}` } });
      assert.equal(weak.status, 304);

      const stale = await fetch(boardUrl, { headers: { 'If-None-Match': '"0000000000000000"' } });
      assert.equal(stale.status, 200);
    } finally {
      await sidecar.close();
    }
  });
});

test('W02: unchanged files and ETag never hide an exited worker', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-probe',
      status: 'running',
      pid: 12345,
      startedAt: new Date().toISOString(),
    });
    const state = path.join(workspaceTrajectoryDir(repo), 'state.json');
    const before = fs.readFileSync(state, 'utf8');
    const first = listWorkspaceBoard(repo, {
      ifNoneMatch: null,
      probe: () => ({ state: 'alive', reason: 'matched' }),
    });
    assert.equal(first.jobs[0].status, 'running');
    const next = listWorkspaceBoard(repo, {
      ifNoneMatch: first.etag,
      probe: () => ({ state: 'exited', reason: 'pid_absent' }),
    });
    assert.notEqual(next.etag, first.etag);
    assert.equal(next.jobs[0].status, 'crashed');
    assert.equal(next.jobs[0].worker_check.reason, 'pid_absent');
    assert.equal(fs.readFileSync(state, 'utf8'), before);
  });
});

test('07-6 detail reuses one identity snapshot across thread and lineage reads', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const sourceFiles = writeJobFixture(repo, {
      id: 'agy-lineage-source',
      status: 'running',
      pid: 42,
      startedAt,
    });
    const childFiles = writeJobFixture(repo, {
      id: 'agy-lineage-child',
      status: 'done',
      pid: null,
      startedAt,
    });
    updateState((state) => {
      const source = state.jobs.find((job) => job.id === 'agy-lineage-source');
      const child = state.jobs.find((job) => job.id === 'agy-lineage-child');
      source.worker_started_at = startedAt;
      source.worker_identity = { pid: 42, born: startedAt };
      child.handed_off_from = source.id;
    }, repo);
    let queries = 0;
    const probe = createWorkerProbe({
      kill: () => {},
      table: () => {
        queries++;
        return [{ pid: 42, born: startedAt }];
      },
    });
    const detail = readBoardJobDetail(repo, 'agy-lineage-child', {
      probe,
    });
    assert.equal(detail.ok, true);
    assert.equal(detail.handed_off_from_meta.status, 'running');
    assert.equal(
      detail.thread_turns.find((turn) => turn.id === 'agy-lineage-source').status,
      'running'
    );
    assert.equal(queries, 1);
    assert.ok(sourceFiles.progress && childFiles.progress);
  });
});

test('W04: conditional GET skips stable rows and observes input changes', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const files = writeJobFixture(repo, {
      id: 'agy-stable',
      status: 'done',
      pid: null,
      startedAt: '2026-01-01T00:00:00Z',
    });
    const server = await startSidecarServer({
      port: 0,
      token: 'fixture',
      workspaceFallback: repo,
      quiet: true,
    });
    const url = server.url + '/api/board?conversationId=';
    const stat = fs.statSync;
    let reads = 0;
    fs.statSync = (file, ...args) => {
      if (file === files.result) reads++;
      return stat(file, ...args);
    };
    try {
      const first = await fetch(url + 'A');
      const headers = { 'If-None-Match': first.headers.get('etag') };
      const body = await first.text();
      assert.match(body, /RESULT BODY/u);
      const initialReads = reads;
      reads = 0;
      const same = await fetch(url + 'A', { headers });
      assert.equal(same.status, 304);
      assert.equal(await same.text(), '');
      assert.ok(
        reads < initialReads,
        `result stat: cold=${initialReads} warm=${reads}, bytes=${Buffer.byteLength(body)}`
      );
      // 无法核验文件版本时仍可对完整构造的结果做条件匹配。
      reads = 0;
      fs.statSync = (file, ...args) => {
        if (file === files.progress && args[0]?.throwIfNoEntry === false)
          throw new Error('unavailable');
        if (file === files.result) reads++;
        return stat(file, ...args);
      };
      const fallback = await fetch(url + 'A', { headers });
      assert.equal(fallback.status, 304);
      assert.ok(reads >= 2, 'unknown version must rebuild the row');
      fs.statSync = stat;
      assert.equal((await fetch(url + 'B', { headers })).status, 200);
      fs.writeFileSync(files.result, 'updated result body');
      const changed = await fetch(url + 'A', { headers });
      assert.equal(changed.status, 200);
      assert.match(await changed.text(), /updated result body/u);
      headers['If-None-Match'] = changed.headers.get('etag');
      fs.writeFileSync(
        files.progress,
        JSON.stringify({
          phase: 'edit',
          total_tool_calls: 9,
          last_event_at: '2026-01-01T00:00:00Z',
        })
      );
      const progress = await fetch(url + 'A', { headers });
      assert.equal(progress.status, 200);
      assert.equal((await progress.json()).jobs[0].total_tool_calls, 9);
      headers['If-None-Match'] = progress.headers.get('etag');
      fs.writeFileSync(files.spec, JSON.stringify({ prompt: 'revised prompt' }));
      const spec = await fetch(url + 'A', { headers });
      assert.equal(spec.status, 200);
      const specBody = await spec.json();
      assert.equal(specBody.jobs[0].prompt_preview, 'revised prompt');
      headers['If-None-Match'] = spec.headers.get('etag');
      const notify = !specBody.ui.notifyOnFinish;
      fs.writeFileSync(
        path.join(repo, 'braid.config.json'),
        JSON.stringify({ ui: { notifyOnFinish: notify } })
      );
      const prefs = await fetch(url + 'A', { headers });
      assert.equal(prefs.status, 200);
      assert.equal((await prefs.json()).ui.notifyOnFinish, notify);
      headers['If-None-Match'] = prefs.headers.get('etag');
      updateState((state) => {
        state.jobs[0].archived_at = '2026-01-02T00:00:00Z';
      }, repo);
      const archived = await fetch(url + 'A', { headers });
      assert.equal(archived.status, 200);
      assert.ok((await archived.json()).jobs[0].archived_at);
      headers['If-None-Match'] = archived.headers.get('etag');
      updateState((state) => {
        state.jobs = [];
      }, repo);
      const removed = await fetch(url + 'A', { headers });
      assert.equal(removed.status, 200);
      assert.deepEqual((await removed.json()).jobs, []);
    } finally {
      fs.statSync = stat;
      await server.close();
    }
  });
});

test('control-actions list short-circuits on a matching board etag', async () => {
  await withTempWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-ctl-etag',
      status: 'done',
      pid: null,
      startedAt: '2026-01-01T00:00:00.000Z',
    });

    const first = await executeControlAction({
      action: 'list',
      workspace: repo,
      currentHost: 'agy',
    });
    assert.equal(first.status, 200);
    assert.match(first.body.etag, /^[0-9a-f]{16}$/u);
    assert.equal(first.body.jobs.length, 1);

    const second = await executeControlAction({
      action: 'list',
      workspace: repo,
      currentHost: 'agy',
      payload: { etag: first.body.etag },
    });
    assert.equal(second.ok, true);
    assert.equal(second.body.not_modified, true);
    assert.equal(second.body.etag, first.body.etag);
    assert.equal(second.body.jobs, undefined);

    // A raw HTTP validator (`"<etag>"`) is accepted too.
    const quoted = await executeControlAction({
      action: 'list',
      workspace: repo,
      payload: { etag: `"${first.body.etag}"` },
    });
    assert.equal(quoted.body.not_modified, true);

    // Any real board change moves the etag, so the next poll gets a full body again.
    updateState((state) => {
      state.jobs[0].status = 'error';
    }, repo);
    const changed = await executeControlAction({
      action: 'list',
      workspace: repo,
      payload: { etag: first.body.etag },
    });
    assert.equal(changed.body.not_modified, undefined);
    assert.notEqual(changed.body.etag, first.body.etag);
  });
});

test('a running job whose only change is elapsed_ms keeps its etag', async () => {
  // `elapsed_ms` grows on every poll and the client already ticks it locally, so it must stay out
  // of the etag or a running board could never revalidate.
  const runningJob = (elapsedMs) => ({
    id: 'run-1',
    target: 'agy',
    status: 'running',
    started_at: '2026-01-01T00:00:00.000Z',
    elapsed_ms: elapsedMs,
    live_state: 'tool_running',
  });
  const board = (elapsedMs) => ({ workspace: '/repo', jobs: [runningJob(elapsedMs)] });
  assert.equal(computeBoardEtag(board(1_000)), computeBoardEtag(board(987_654)));
  assert.notEqual(
    computeBoardEtag(board(1_000)),
    computeBoardEtag({
      workspace: '/repo',
      jobs: [{ ...runningJob(1_000), live_state: 'thinking' }],
    }),
    'a real live-state change still moves the etag'
  );

  await withTempWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-run-etag',
      status: 'running',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const first = await executeControlAction({
      action: 'list',
      workspace: repo,
      currentHost: 'agy',
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.jobs[0].status, 'running');
    const elapsedAtRead = first.body.jobs[0].elapsed_ms;

    // Let the wall clock advance so the next read really reports a different elapsed_ms.
    await new Promise((resolve) => setTimeout(resolve, 12));
    const second = await executeControlAction({
      action: 'list',
      workspace: repo,
      currentHost: 'agy',
      payload: { etag: first.body.etag },
    });
    assert.equal(second.body.not_modified, true, 'a running job still revalidates to 304');
    assert.equal(second.body.etag, first.body.etag);

    // The field itself stays on the serialized job: only the etag input list dropped it.
    const plain = await executeControlAction({
      action: 'list',
      workspace: repo,
      currentHost: 'agy',
    });
    assert.equal(typeof plain.body.jobs[0].elapsed_ms, 'number');
    assert.ok(plain.body.jobs[0].elapsed_ms > elapsedAtRead);
  });
});

test('an advisory loop notice reaches the board row, the detail and the etag', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const files = writeJobFixture(repo, {
      id: 'agy-stuck-001',
      status: 'running',
      pid: process.pid,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const before = listWorkspaceBoard(repo);
    assert.equal(before.jobs[0].stuck_notice, null, 'a calm job carries an explicit null');

    const notice = {
      pattern: 'repeated_error',
      count: 3,
      tool: 'bash',
      detected_at: new Date().toISOString(),
    };
    const progress = JSON.parse(fs.readFileSync(files.progress, 'utf8'));
    fs.writeFileSync(files.progress, JSON.stringify({ ...progress, stuck_notice: notice }));

    const after = listWorkspaceBoard(repo);
    assert.deepEqual(after.jobs[0].stuck_notice, notice);
    assert.notEqual(after.etag, before.etag, 'a new loop notice must move the board etag');
    const detail = readBoardJobDetail(repo, 'agy-stuck-001');
    assert.deepEqual(detail.progress.stuck_notice, notice, 'the detail keeps the notice');
  });
});

test('(filePath, mtimeMs, size) JSON cache hits unchanged files and drops updated ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-board-cache-'));
  try {
    const file = path.join(dir, 'progress.json');
    fs.writeFileSync(file, JSON.stringify({ n: 1 }));
    const first = readJsonCached(file);
    assert.deepEqual(first, { n: 1 });
    assert.equal(readJsonCached(file), first);

    fs.writeFileSync(file, JSON.stringify({ n: 2, more: true }));
    const updated = readJsonCached(file);
    assert.deepEqual(updated, { n: 2, more: true });
    assert.notEqual(updated, first);
    assert.equal(readJsonCached(file), updated);

    assert.equal(readJsonCached(path.join(dir, 'missing.json')), null);
    fs.writeFileSync(file, '{ not json');
    assert.equal(readJsonCached(file), null);
  } finally {
    rmTree(dir);
  }
});

test('a run crossing the stale threshold moves the etag so a 304 cannot hide the hint', () => {
  const busyJob = (staleBusy) => ({
    id: 'run-1',
    target: 'agy',
    status: 'running',
    started_at: '2026-01-01T00:00:00.000Z',
    stale_busy: staleBusy,
  });
  const board = (staleBusy) => ({ workspace: '/repo', jobs: [busyJob(staleBusy)] });
  assert.notEqual(computeBoardEtag(board(false)), computeBoardEtag(board(true)));
});

test('board, incremental and full detail preserve progress during a reconnect storm', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const id = 'agy-reconnect';
    const startedAt = new Date(Date.now() - 220_000).toISOString();
    const files = writeJobFixture(repo, { id, status: 'running', pid: process.pid, startedAt });
    const progress = {
      live_state: 'stalled',
      last_event_at: new Date(Date.now() - 2000).toISOString(),
      last_progress_at: new Date(Date.now() - 210_000).toISOString(),
    };
    fs.writeFileSync(files.progress, JSON.stringify(progress));
    const board = listWorkspaceBoard(repo);
    const job = board.jobs.find((entry) => entry.id === id);
    assert.equal(job.last_progress_at, progress.last_progress_at);
    assert.ok(job.stale_silence_ms >= 210_000);
    assert.ok(job.heartbeat_age_seconds < 10);
    for (const sinceOffset of [0, 1]) {
      const detail = readBoardJobDetail(repo, id, { sinceOffset });
      assert.equal(detail.progress.last_progress_at, progress.last_progress_at);
    }
    const before = computeBoardEtag(board);
    job.last_progress_at = progress.last_event_at;
    assert.notEqual(computeBoardEtag(board), before);
  });
});

test('board invalidates on preference, verification and receipt changes', () => {
  const receipts = [{ status: 'delivered' }, { status: 'pending' }];
  const job = { id: 'j', callback_receipts: summarizeCallbackReceipts(receipts) };
  const etag = (ui = {}) => computeBoardEtag({ ui, jobs: [job] });
  assert.equal(job.callback_receipts.status, 'pending');
  assert.equal(job.callback_receipts.failed, 0);
  assert.notEqual(etag(), etag({ notify: true }));
  const initial = etag();
  job.verification = { ok: false };
  assert.notEqual(etag(), initial);
  receipts[1].status = 'unknown';
  job.callback_receipts = summarizeCallbackReceipts(receipts);
  assert.equal(job.callback_receipts.status, 'unknown');
  const old = etag();
  receipts[1].error = 'interrupted';
  job.callback_receipts = summarizeCallbackReceipts(receipts);
  assert.notEqual(etag(), old);
});

test('board queries flag stale busy jobs and downgrade dead workers without writing', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const staleAt = new Date(Date.now() - STALE_BUSY_THRESHOLD_MS - 60_000).toISOString();
    writeJobFixture(repo, {
      id: 'agy-stale-001',
      status: 'running',
      pid: process.pid,
      startedAt: staleAt,
    });
    writeJobFixture(repo, {
      id: 'agy-dead-001',
      status: 'running',
      pid: 2147483646,
      startedAt: staleAt,
    });

    const stateFile = path.join(workspaceTrajectoryDir(repo), 'state.json');
    const before = fs.readFileSync(stateFile, 'utf8');
    const board = listWorkspaceBoard(repo);

    const staleItem = board.jobs.find((job) => job.id === 'agy-stale-001');
    assert.equal(staleItem.status, 'running');
    assert.equal(staleItem.stale_busy, true);
    assert.ok(staleItem.stale_silence_ms > STALE_BUSY_THRESHOLD_MS);

    const deadItem = board.jobs.find((job) => job.id === 'agy-dead-001');
    assert.equal(deadItem.status, 'crashed');
    assert.equal(deadItem.stale_busy, undefined);

    assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
  });
});

test('repo-family caches worktree lists and invalidates them through fs.watch', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    commitInitialRepo(repo);
    clearRepoFamilyCaches();
    const wt1 = path.join(home, 'wt-one');
    runGit(['worktree', 'add', '-q', '-b', 'wt-one', wt1], repo);
    try {
      const commonDir = gitCommonDir(repo);
      assert.ok(commonDir);
      const roots = listRepoWorktreeRoots(repo, commonDir);
      assert.equal(roots.length, 2);
      // Same array instance: the second call never shells out to git.
      assert.equal(listRepoWorktreeRoots(repo, commonDir), roots);

      const wt2 = path.join(home, 'wt-two');
      runGit(['worktree', 'add', '-q', '-b', 'wt-two', wt2], repo);
      assert.ok(
        await waitFor(() => listRepoWorktreeRoots(repo, commonDir).length === 3),
        'creating a worktree did not invalidate worktreeListCache'
      );

      runGit(['worktree', 'remove', '--force', wt2], repo);
      assert.ok(
        await waitFor(() => listRepoWorktreeRoots(repo, commonDir).length === 2),
        'removing a worktree did not invalidate worktreeListCache'
      );
    } finally {
      clearRepoFamilyCaches();
    }

    // Cleanup is idempotent (watchers already closed) and leaves the module fully usable.
    clearRepoFamilyCaches();
    clearRepoFamilyCaches();
    const commonDir = gitCommonDir(repo);
    const rearmed = listRepoWorktreeRoots(repo, commonDir);
    assert.ok(rearmed.length >= 1);
    assert.equal(listRepoWorktreeRoots(repo, commonDir), rearmed);
    clearRepoFamilyCaches();
  });
});

test('deleting a watched repo closes the watcher instead of hanging process exit', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    commitInitialRepo(repo);
    clearRepoFamilyCaches();
    const wt = path.join(home, 'wt-watch');
    runGit(['worktree', 'add', '-q', '-b', 'wt-watch', wt], repo);
    assert.ok(fs.existsSync(path.join(repo, '.git', 'worktrees')), 'linked worktree dir missing');

    const script = path.join(home, 'watch-exit.mjs');
    fs.writeFileSync(script, WATCH_EXIT_SCRIPT);
    const child = spawnSync(process.execPath, [script, repo], {
      cwd: home,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: buildChildEnv({ BRAID_HOME: home, BRAID_CONFIG_DIR: home }),
    });
    assert.equal(child.status, 0, `deleted watcher dir hung exit: ${child.signal || child.stderr}`);
    assert.equal(child.stdout, 'watched 2', child.stderr);
    assert.equal(fs.existsSync(repo), false);
  });
});

// Write the same settled file mix as P0-03, bypassing the normal state retention limit.
function settledFixture(repo, count, label = 'A') {
  const dir = workspaceStateDir(repo);
  const state = path.join(dir, 'state.json');
  const jobs = Array.from({ length: count }, (_, i) => {
    const id = `codex-${i}`;
    const files = buildJobArtifactPaths(path.join(dir, 'jobs'), id);
    fs.writeFileSync(files.spec_file, JSON.stringify({ prompt: `task ${label}` }));
    fs.writeFileSync(files.result_file, `result ${label}`);
    fs.writeFileSync(`${files.result_file}.status.json`, '{"status":"done","reason":"ok"}');
    return {
      id,
      target: 'codex',
      cwd: repo,
      status: 'done',
      started_at: '2026-01-01T00:00:00Z',
      finished_at: '2026-01-01T00:01:00Z',
      model: `model-${label}`,
      ...files,
    };
  });
  const save = (size = count) => {
    fs.writeFileSync(state, JSON.stringify({ workspace_root: repo, jobs: jobs.slice(0, size) }));
  };
  save();
  return { jobs, save, state };
}

function measureBoard(repo, options) {
  const dir = path.join(workspaceTrajectoryDir(repo), 'jobs');
  const reads = [];
  const stats = [];
  const { statSync, readFileSync, openSync } = fs;
  const artifact = (file) => typeof file === 'string' && path.dirname(file) === dir;
  fs.statSync = (file, ...args) => {
    if (artifact(file)) stats.push(file);
    return statSync(file, ...args);
  };
  fs.readFileSync = (file, ...args) => {
    if (artifact(file)) reads.push(file);
    return readFileSync(file, ...args);
  };
  fs.openSync = (file, ...args) => {
    if (artifact(file) && file.endsWith('.result.md')) reads.push(file);
    return openSync(file, ...args);
  };
  try {
    return { board: listWorkspaceBoard(repo, options), reads, stats };
  } finally {
    Object.assign(fs, { statSync, readFileSync, openSync });
  }
}

test('P1-02: 500 settled rows stay hot across the two-JSON-per-job eviction cliff', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { jobs, save } = settledFixture(repo, 500);
    for (const size of [249, 250, 251, 500]) {
      save(size);
      const first = listWorkspaceBoard(repo, { ifNoneMatch: null });
      assert.equal(first.jobs.length, size);
      const hot = measureBoard(repo, { ifNoneMatch: null });
      assert.equal(hot.reads.length, 0, `${size} rows: ${hot.reads.length} artifact reads`);
      assert.deepEqual(hot.board, { ...first, updated_at: hot.board.updated_at });
    }
    const { board, reads, stats } = measureBoard(repo);
    assert.equal(reads.length, 0);
    assert.equal(stats.length, new Set(stats).size, 'one probe per artifact on a plain read');
    const filtered = measureBoard(repo, {
      trajectoryDir: workspaceTrajectoryDir(repo),
      jobFilter: () => true,
    });
    assert.equal(filtered.reads.length, 0, 'JSON and result caches also hit without row reuse');
    assert.deepEqual(filtered.board.jobs, board.jobs);
    const match = measureBoard(repo, { ifNoneMatch: `W/"${board.etag}"` });
    assert.deepEqual(match.board, { not_modified: true, etag: board.etag });
    assert.equal(match.reads.length, 0);
    assert.ok(match.stats.length <= 3 * jobs.length, 'batch absent progress checks');

    const job = jobs[250];
    fs.writeFileSync(job.progress_file, '{"total_tool_calls":7}');
    const next = measureBoard(repo, { ifNoneMatch: board.etag });
    assert.deepEqual(next.reads, [job.progress_file]);
    assert.equal(next.stats.filter((file) => file === jobs[0].result_file).length, 1);
    assert.equal(next.board.jobs.find((row) => row.id === job.id).total_tool_calls, 7);
    fs.unlinkSync(job.progress_file);
    assert.equal(listWorkspaceBoard(repo, { ifNoneMatch: next.board.etag }).etag, board.etag);
  });
});

test('P1-02: equal-length edits invalidate only the changed artifact and row', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { jobs, save, state } = settledFixture(repo, 2);
    const [job, other] = jobs;
    const meta = `${job.result_file}.status.json`;
    const stamp = 1767225660;
    for (const file of [job.spec_file, job.result_file, meta, state]) {
      fs.utimesSync(file, stamp, stamp);
    }
    let board = listWorkspaceBoard(repo, { ifNoneMatch: null });
    const refresh = (reads) => {
      const next = measureBoard(repo, { ifNoneMatch: board.etag });
      assert.deepEqual(next.reads, reads);
      assert.notEqual(next.board.etag, board.etag);
      const unchanged = (value) => value.jobs.find((row) => row.id === other.id);
      assert.deepEqual(unchanged(next.board), unchanged(board));
      board = next.board;
      assert.deepEqual(listWorkspaceBoard(repo, { ifNoneMatch: board.etag }), {
        not_modified: true,
        etag: board.etag,
      });
      return board.jobs.find((row) => row.id === job.id);
    };
    const rewrite = (file, text) => {
      assert.equal(Buffer.byteLength(text), fs.statSync(file).size);
      fs.writeFileSync(file, text);
      fs.utimesSync(file, stamp, stamp);
      return refresh([file]);
    };
    assert.equal(rewrite(job.result_file, 'result B').latest_text, 'result B');
    assert.equal(rewrite(meta, '{"status":"done","reason":"no"}').reason, 'no');
    assert.equal(rewrite(job.spec_file, '{"prompt":"task B"}').prompt_preview, 'task B');
    job.model = 'model-B';
    save();
    fs.utimesSync(state, stamp, stamp);
    assert.equal(refresh([]).model, 'model-B');
    fs.utimesSync(meta, stamp + 2, stamp + 2);
    const touched = measureBoard(repo, { ifNoneMatch: board.etag });
    assert.deepEqual(touched.reads, [meta]);
    assert.equal(touched.board.etag, board.etag, 'unchanged projection keeps its ETag');
    fs.unlinkSync(job.result_file);
    assert.equal(refresh([]).has_result, false);
  });
});

test('P1-02: failed reads and caller edits cannot poison a later response', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { jobs } = settledFixture(repo, 1);
    const { readFileSync } = fs;
    fs.readFileSync = (file, ...args) => {
      if (file === jobs[0].spec_file) throw new Error('unavailable');
      return readFileSync(file, ...args);
    };
    let first;
    try {
      first = listWorkspaceBoard(repo, { ifNoneMatch: null });
    } finally {
      fs.readFileSync = readFileSync;
    }
    assert.equal(first.jobs[0].prompt_preview, '');
    const recovered = listWorkspaceBoard(repo, { ifNoneMatch: first.etag });
    assert.equal(recovered.jobs[0].prompt_preview, 'task A');
    recovered.jobs[0].recovery.reasons.push('poisoned');
    const next = listWorkspaceBoard(repo);
    assert.deepEqual(next.jobs[0].recovery.reasons, []);
    assert.equal(next.etag, recovered.etag);
  });
});

test('P1-02: reruns cannot reuse a previous execution at the same result path', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const { jobs, save } = settledFixture(repo, 1);
    const [job] = jobs;
    job.workflow = { execution_seq: 1 };
    save();
    const first = listWorkspaceBoard(repo, { ifNoneMatch: null });
    assert.equal(first.jobs[0].latest_text, 'result A');
    job.workflow.execution_seq++;
    save();
    const rerun = listWorkspaceBoard(repo, { ifNoneMatch: first.etag });
    assert.equal(rerun.jobs[0].has_result, false);
    assert.equal(rerun.jobs[0].reason, null);
    assert.notEqual(rerun.jobs[0].execution_id, first.jobs[0].execution_id);
    fs.writeFileSync(job.result_file, 'result for rerun');
    const meta = { status: 'done', execution_seq: 2, reason: 'new' };
    fs.writeFileSync(`${job.result_file}.status.json`, JSON.stringify(meta));
    const current = listWorkspaceBoard(repo, { ifNoneMatch: rerun.etag });
    assert.equal(current.jobs[0].latest_text, 'result for rerun');
    assert.equal(current.jobs[0].reason, 'new');
  });
});

test('P1-02: same IDs across roots and trajectories survive archive and delete', async () => {
  await withTempWorkspaces(2, async ({ repos: [a, b] }) => {
    const child = path.join(a, 'child');
    fs.mkdirSync(child);
    runGit(['init', '-q'], child);
    settledFixture(a, 1);
    settledFixture(child, 1, 'C');
    settledFixture(b, 1, 'B');
    clearRepoFamilyCaches();
    const first = listWorkspaceBoard(a, { ifNoneMatch: null });
    const second = listWorkspaceBoard(b, { ifNoneMatch: first.etag });
    assert.deepEqual(
      second.jobs.map((row) => row.latest_text),
      ['result B']
    );
    const family = listWorkspaceBoard(a, { ifNoneMatch: second.etag });
    assert.equal(family.etag, first.etag);
    assert.deepEqual(family.jobs.map((row) => row.latest_text).sort(), ['result A', 'result C']);
    const options = { ids: ['codex-0'], trajectoryDir: workspaceTrajectoryDir(child) };
    assert.equal(archiveWorkspaceJobs(child, options).ok, true);
    const archived = listWorkspaceBoard(a, { ifNoneMatch: first.etag });
    assert.ok(archived.jobs.find((row) => row.workspace_root === child).archived_at);
    assert.equal(archived.jobs.find((row) => row.workspace_root === a).archived_at, null);
    assert.equal((await deleteWorkspaceJobs(child, options)).ok, true);
    const removed = listWorkspaceBoard(a, { ifNoneMatch: archived.etag });
    assert.deepEqual(
      removed.jobs.map((row) => row.latest_text),
      ['result A']
    );
    assert.equal(listWorkspaceBoard(b, { ifNoneMatch: second.etag }).not_modified, true);
    assert.deepEqual(listWorkspaceBoard(a, { trajectoryDir: options.trajectoryDir }).jobs, []);
  });
});
