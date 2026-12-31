import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  executeControlAction,
  listWorkspaceBoard,
  readBoardJobDetail,
} from '../helpers/native.mjs';
import { startSidecarServer } from '../helpers/sidecar.mjs';
import { withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';
import { updateState, workspaceStateDir, workspaceTrajectoryDir } from '../helpers/state.mjs';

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

// Mirrors the native stale-busy window: a running job silent beyond it carries `stale_busy`.
const STALE_BUSY_THRESHOLD_MS = 15 * 60 * 1000;

// Both BRAID_HOME and BRAID_CONFIG_DIR must point at the temp home so no native call
// can ever read or write the real user profile.
async function withIsolatedWorkspace(fn) {
  return withTempWorkspace(async ({ repo, home }) => {
    const prevConfigDir = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repo, home });
    } finally {
      if (prevConfigDir === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevConfigDir;
    }
  });
}

async function withIsolatedWorkspaces(count, fn) {
  return withTempWorkspaces(count, async ({ repos, home }) => {
    const prevConfigDir = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_CONFIG_DIR = home;
    try {
      return await fn({ repos, home });
    } finally {
      if (prevConfigDir === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevConfigDir;
    }
  });
}

function runGit(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
}

// The native sidecar `/api/ctl` list action is the conditional-board surface (ETag in, 304 out).
async function boardCall(repo, payload = {}) {
  return executeControlAction({ action: 'list', workspace: repo, payload });
}

// A synthetic job is enough here: the incremental contract only depends on the stored file paths.
function writeJobFixture(
  repo,
  { id, status, pid, startedAt, lastEventAt = startedAt, progress, spec, result, extra = {} }
) {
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
    JSON.stringify(
      progress ?? {
        phase: 'edit',
        total_tool_calls: 2,
        latest_text: 'working',
        last_event_at: lastEventAt,
        touched_files: ['src/a.mjs'],
      }
    )
  );
  fs.writeFileSync(files.result, result ?? 'RESULT BODY\n');
  fs.writeFileSync(
    files.spec,
    JSON.stringify(spec ?? { prompt: 'SECRET PROMPT TEXT', envelope: 'SECRET ENVELOPE' })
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
      ...extra,
    });
  }, repo);
  return files;
}

test('readBoardJobDetail incremental mode sends only the appended timeline entries', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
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
  await withIsolatedWorkspace(async ({ repo }) => {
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
  await withIsolatedWorkspace(async ({ repo }) => {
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
  await withIsolatedWorkspace(async ({ repo }) => {
    const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      writeJobFixture(repo, {
        id: 'agy-probe',
        status: 'running',
        pid: worker.pid,
        startedAt: new Date().toISOString(),
      });
      const state = path.join(workspaceTrajectoryDir(repo), 'state.json');
      const before = fs.readFileSync(state, 'utf8');
      const first = await boardCall(repo);
      assert.equal(first.status, 200);
      assert.equal(first.body.jobs[0].status, 'running');
      const exited = new Promise((resolve) => worker.once('exit', resolve));
      worker.kill();
      await exited;
      const next = await boardCall(repo, { etag: first.body.etag });
      assert.equal(next.status, 200);
      assert.equal(next.body.not_modified, undefined);
      assert.notEqual(next.body.etag, first.body.etag);
      assert.equal(next.body.jobs[0].status, 'crashed');
      assert.equal(next.body.jobs[0].worker_check.reason, 'pid_absent');
      assert.equal(fs.readFileSync(state, 'utf8'), before);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    }
  });
});

test('W04: conditional GET revalidates and observes input changes', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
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
    });
    const url = server.url + '/api/board?conversationId=';
    try {
      const first = await fetch(url + 'A');
      const headers = { 'If-None-Match': first.headers.get('etag') };
      const body = await first.text();
      assert.match(body, /RESULT BODY/u);
      const same = await fetch(url + 'A', { headers });
      assert.equal(same.status, 304);
      assert.equal(await same.text(), '');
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
      await server.close();
    }
  });
});

test('control-actions list short-circuits on a matching board etag', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-ctl-etag',
      status: 'done',
      pid: null,
      startedAt: '2026-01-01T00:00:00.000Z',
    });

    const first = await executeControlAction({
      action: 'list',
      workspace: repo,
    });
    assert.equal(first.status, 200);
    assert.match(first.body.etag, /^[0-9a-f]{16}$/u);
    assert.equal(first.body.jobs.length, 1);

    const second = await executeControlAction({
      action: 'list',
      workspace: repo,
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
  await withIsolatedWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-run-etag',
      status: 'running',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const first = await executeControlAction({
      action: 'list',
      workspace: repo,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.jobs[0].status, 'running');
    const elapsedAtRead = first.body.jobs[0].elapsed_ms;

    // Let the wall clock advance so the next read really reports a different elapsed_ms.
    await new Promise((resolve) => setTimeout(resolve, 12));
    const second = await executeControlAction({
      action: 'list',
      workspace: repo,
      payload: { etag: first.body.etag },
    });
    assert.equal(second.body.not_modified, true, 'a running job still revalidates to 304');
    assert.equal(second.body.etag, first.body.etag);

    // The field itself stays on the serialized job: only the etag input list dropped it.
    const plain = await executeControlAction({
      action: 'list',
      workspace: repo,
    });
    assert.equal(typeof plain.body.jobs[0].elapsed_ms, 'number');
    assert.ok(plain.body.jobs[0].elapsed_ms > elapsedAtRead);
  });
});

test('an advisory loop notice reaches the board row, the detail and the etag', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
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

test('a run crossing the stale threshold moves the etag to defeat a 304', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    const startedAt = new Date(Date.now() - STALE_BUSY_THRESHOLD_MS - 60_000).toISOString();
    const now = new Date().toISOString();
    const files = writeJobFixture(repo, {
      id: 'agy-stale-002',
      status: 'running',
      pid: process.pid,
      startedAt,
      progress: {
        phase: 'edit',
        latest_text: 'working',
        last_event_at: now,
        last_progress_at: now,
      },
    });
    const first = await boardCall(repo);
    assert.equal(first.status, 200);
    assert.equal(first.body.jobs[0].stale_busy, undefined);

    // Silence from the worker crosses the threshold while nothing else on the row changes.
    fs.writeFileSync(
      files.progress,
      JSON.stringify({
        phase: 'edit',
        latest_text: 'working',
        last_event_at: now,
        last_progress_at: startedAt,
      })
    );
    const second = await boardCall(repo, { etag: first.body.etag });
    assert.equal(second.status, 200);
    assert.equal(second.body.not_modified, undefined);
    assert.notEqual(second.body.etag, first.body.etag);
    assert.equal(second.body.jobs[0].stale_busy, true);
    assert.ok(second.body.jobs[0].stale_silence_ms > STALE_BUSY_THRESHOLD_MS);
  });
});

test('board, incremental and full detail preserve progress during a reconnect storm', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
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
  });
});

test('board invalidates on preference, verification and receipt changes', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    writeJobFixture(repo, {
      id: 'agy-invalidate',
      status: 'done',
      pid: null,
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const first = await boardCall(repo);
    assert.equal(first.status, 200);
    let etag = first.body.etag;

    const notify = !first.body.ui.notifyOnFinish;
    fs.writeFileSync(
      path.join(repo, 'braid.config.json'),
      JSON.stringify({ ui: { notifyOnFinish: notify } })
    );
    const pref = await boardCall(repo, { etag });
    assert.equal(pref.status, 200);
    assert.equal(pref.body.ui.notifyOnFinish, notify);
    assert.notEqual(pref.body.etag, etag);
    etag = pref.body.etag;

    const receipts = [{ status: 'delivered' }, { status: 'pending' }];
    updateState((state) => {
      state.jobs[0].callback_receipts = receipts;
    }, repo);
    const receiptBoard = await boardCall(repo, { etag });
    assert.equal(receiptBoard.status, 200);
    assert.notEqual(receiptBoard.body.etag, etag);
    const summary = receiptBoard.body.jobs[0].callback_receipts;
    assert.equal(summary.status, 'pending');
    assert.equal(summary.failed, 0);
    etag = receiptBoard.body.etag;

    updateState((state) => {
      state.jobs[0].verification = { ok: false };
    }, repo);
    const verified = await boardCall(repo, { etag });
    assert.equal(verified.status, 200);
    assert.deepEqual(verified.body.jobs[0].verification, { ok: false });
    assert.notEqual(verified.body.etag, etag);
    etag = verified.body.etag;

    receipts[1] = { status: 'unknown' };
    updateState((state) => {
      state.jobs[0].callback_receipts = [...receipts];
    }, repo);
    const unknown = await boardCall(repo, { etag });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.jobs[0].callback_receipts.status, 'unknown');
    assert.notEqual(unknown.body.etag, etag);
    etag = unknown.body.etag;

    receipts[1] = { status: 'unknown', error: 'interrupted' };
    updateState((state) => {
      state.jobs[0].callback_receipts = [...receipts];
    }, repo);
    const errored = await boardCall(repo, { etag });
    assert.equal(errored.status, 200);
    assert.notEqual(errored.body.etag, etag);
  });
});

test('board queries flag stale busy jobs and downgrade dead workers without writing', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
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

// Write the same settled file mix as P0-03, bypassing the normal state retention limit.
// Native validates artifact paths against the job id, so every file lives under jobs/<id>.*.
function buildJobArtifactPaths(jobsDir, id) {
  const base = path.join(jobsDir, id);
  return {
    events_file: `${base}.events.jsonl`,
    progress_file: `${base}.progress.json`,
    result_file: `${base}.result.md`,
    spec_file: `${base}.spec.json`,
    log_file: `${base}.log`,
    trace_file: `${base}.trace.json`,
    cancel_file: `${base}.spec.cancel`,
  };
}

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

test('P1-02: 500 settled rows keep a stable ETag and observe progress changes', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    const { jobs, save } = settledFixture(repo, 500);
    for (const size of [249, 250, 251, 500]) {
      save(size);
      const first = await boardCall(repo);
      assert.equal(first.status, 200);
      assert.equal(first.body.jobs.length, size);
      const again = await boardCall(repo);
      assert.equal(again.body.etag, first.body.etag, `${size} rows keep one ETag`);
      assert.deepEqual(again.body.jobs, first.body.jobs);
    }
    const board = (await boardCall(repo)).body;
    const match = await boardCall(repo, { etag: `W/"${board.etag}"` });
    assert.equal(match.body.not_modified, true);
    assert.equal(match.body.etag, board.etag);
    assert.equal(match.body.jobs, undefined);

    const job = jobs[250];
    fs.writeFileSync(job.progress_file, '{"total_tool_calls":7}');
    const next = await boardCall(repo, { etag: board.etag });
    assert.notEqual(next.body.etag, board.etag);
    assert.equal(next.body.jobs.find((row) => row.id === job.id).total_tool_calls, 7);
    assert.equal(next.body.jobs.length, 500);
    fs.unlinkSync(job.progress_file);
    const restored = await boardCall(repo, { etag: next.body.etag });
    assert.equal(restored.body.etag, board.etag);
  });
});

test('P1-02: equal-length edits invalidate only the changed artifact and row', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    const { jobs, save, state } = settledFixture(repo, 2);
    const [job, other] = jobs;
    const meta = `${job.result_file}.status.json`;
    const stamp = 1767225660;
    for (const file of [job.spec_file, job.result_file, meta, state]) {
      fs.utimesSync(file, stamp, stamp);
    }
    let board = (await boardCall(repo)).body;
    const refresh = async () => {
      const next = await boardCall(repo, { etag: board.etag });
      assert.equal(next.status, 200);
      assert.notEqual(next.body.etag, board.etag);
      const unchanged = (value) => value.jobs.find((row) => row.id === other.id);
      assert.deepEqual(unchanged(next.body), unchanged(board));
      board = next.body;
      const revalidated = await boardCall(repo, { etag: board.etag });
      assert.equal(revalidated.body.not_modified, true);
      assert.equal(revalidated.body.etag, board.etag);
      return board.jobs.find((row) => row.id === job.id);
    };
    const rewrite = async (file, text) => {
      assert.equal(Buffer.byteLength(text), fs.statSync(file).size);
      fs.writeFileSync(file, text);
      fs.utimesSync(file, stamp, stamp);
      return refresh();
    };
    assert.equal((await rewrite(job.result_file, 'result B')).latest_text, 'result B');
    assert.equal((await rewrite(meta, '{"status":"done","reason":"no"}')).reason, 'no');
    assert.equal((await rewrite(job.spec_file, '{"prompt":"task B"}')).prompt_preview, 'task B');
    job.model = 'model-B';
    save();
    fs.utimesSync(state, stamp, stamp);
    assert.equal((await refresh()).model, 'model-B');
    fs.utimesSync(meta, stamp + 2, stamp + 2);
    const touched = await boardCall(repo, { etag: board.etag });
    assert.equal(touched.body.etag, board.etag, 'unchanged projection keeps its ETag');
    fs.unlinkSync(job.result_file);
    assert.equal((await refresh()).has_result, false);
  });
});

test('P1-02: reruns cannot reuse a previous execution at the same result path', async () => {
  await withIsolatedWorkspace(async ({ repo }) => {
    const { jobs, save } = settledFixture(repo, 1);
    const [job] = jobs;
    job.workflow = { execution_seq: 1 };
    save();
    const first = listWorkspaceBoard(repo);
    assert.equal(first.jobs[0].latest_text, 'result A');
    job.workflow.execution_seq++;
    save();
    const rerun = listWorkspaceBoard(repo);
    assert.equal(rerun.jobs[0].has_result, false);
    assert.equal(rerun.jobs[0].reason, null);
    assert.notEqual(rerun.jobs[0].execution_id, first.jobs[0].execution_id);
    fs.writeFileSync(job.result_file, 'result for rerun');
    const meta = { status: 'done', execution_seq: 2, reason: 'new' };
    fs.writeFileSync(`${job.result_file}.status.json`, JSON.stringify(meta));
    const current = listWorkspaceBoard(repo);
    assert.equal(current.jobs[0].latest_text, 'result for rerun');
    assert.equal(current.jobs[0].reason, 'new');
  });
});

test('P1-02: same IDs across roots and trajectories survive archive and delete', async () => {
  await withIsolatedWorkspaces(2, async ({ repos: [a, b] }) => {
    const child = path.join(a, 'child');
    fs.mkdirSync(child);
    runGit(['init', '-q'], child);
    settledFixture(a, 1);
    settledFixture(child, 1, 'C');
    settledFixture(b, 1, 'B');
    const first = (await boardCall(a)).body;
    const second = (await boardCall(b, { etag: first.etag })).body;
    assert.deepEqual(
      second.jobs.map((row) => row.latest_text),
      ['result B']
    );
    const family = (await boardCall(a, { etag: second.etag })).body;
    assert.equal(family.etag, first.etag);
    assert.deepEqual(family.jobs.map((row) => row.latest_text).sort(), ['result A', 'result C']);
    const options = { ids: ['codex-0'], trajectoryDir: workspaceTrajectoryDir(child) };
    const archivedRes = await executeControlAction({
      action: 'archive',
      workspace: child,
      trajectoryDir: options.trajectoryDir,
      payload: { ids: options.ids },
    });
    assert.equal(archivedRes.body.ok, true);
    const archived = (await boardCall(a, { etag: first.etag })).body;
    assert.ok(archived.jobs.find((row) => row.workspace_root === child).archived_at);
    assert.equal(archived.jobs.find((row) => row.workspace_root === a).archived_at, null);
    const deletedRes = await executeControlAction({
      action: 'delete',
      workspace: child,
      trajectoryDir: options.trajectoryDir,
      payload: { ids: options.ids },
    });
    assert.equal(deletedRes.body.ok, true);
    const removed = (await boardCall(a, { etag: archived.etag })).body;
    assert.deepEqual(
      removed.jobs.map((row) => row.latest_text),
      ['result A']
    );
    assert.equal((await boardCall(b, { etag: second.etag })).body.not_modified, true);
    const childTrajectory = await executeControlAction({
      action: 'list',
      workspace: a,
      trajectoryDir: options.trajectoryDir,
    });
    assert.deepEqual(childTrajectory.body.jobs, []);
  });
});
