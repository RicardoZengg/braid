import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import {
  buildDshCompletionReport,
  clearDshReportReinjectCache,
  computeReinjectKey,
  queueDshReportReinject,
  reconcileDshReportReinject,
  watchDshReportReinject,
} from '../../src/dsh-report-reinject.mjs';
import { loadTrajectoryJobs, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { clearRepoFamilyCaches } from '../../src/repo-family.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

const API_KEY = `sk-${'c'.repeat(32)}`;

function makeDshJob(id, sessionId, cwd, extra = {}) {
  const now = Date.now();
  return {
    id,
    target: 'dsh',
    model: 'deepseek-flash',
    effort: 'inherit',
    status: 'done',
    caller_host: 'dsh',
    caller_session_id: sessionId,
    cwd,
    started_at: new Date(now - 2000).toISOString(),
    finished_at: new Date(now).toISOString(),
    workspace_delta: ['M a.mjs', 'A b.mjs'],
    ...extra,
  };
}

function pendingReceipt(job, resultText) {
  return {
    key: computeReinjectKey(job),
    job_id: job.id,
    target_session: job.caller_session_id,
    event: 'done',
    status: 'pending',
    report: buildDshCompletionReport(job, { resultText }),
    updated_at: new Date().toISOString(),
  };
}

function seedJob(cwd, job) {
  updateState((state) => {
    state.jobs.push(job);
  }, cwd);
}

const readSavedJob = (cwd, id) =>
  loadTrajectoryJobs(workspaceStateDir(cwd)).find((job) => job.id === id);

test('[braid-report] stays under 500 chars, redacts secrets, and drops machine footers', () => {
  const job = makeDshJob('dsh-r-format', 'sess-format', 'C:\\ws');
  const report = buildDshCompletionReport(job, {
    resultText: 'All good.\n\n---\n[braid workspace delta]\n- M a.mjs',
  });
  assert.ok(report.startsWith('[braid-report] job=dsh-r-format target=dsh '));
  assert.match(report, /model=deepseek-flash status=done duration=2s files=2/u);
  assert.ok(!report.includes('[braid workspace delta]'));
  assert.ok(!report.includes('---'));
  const failed = buildDshCompletionReport({
    ...job,
    verification: { ok: false, exit_code: 2 },
    warnings: true,
  });
  assert.match(failed, /status=done .*verification=failed verify_exit=2 warnings=true/u);
  assert.match(report, /All good\./u);

  const huge = buildDshCompletionReport(job, { resultText: `${API_KEY}\n${'x'.repeat(4000)}` });
  assert.ok(Array.from(huge).length <= 499);
  assert.ok(!huge.includes(API_KEY));
  assert.match(huge, /\[REDACTED:API_KEY\]/u);

  const longId = buildDshCompletionReport({ ...job, id: 'z'.repeat(600) }, { resultText: 'body' });
  assert.ok(Array.from(longId).length <= 499);

  const empty = buildDshCompletionReport(job, { resultText: '' });
  assert.equal(
    empty,
    '[braid-report] job=dsh-r-format target=dsh model=deepseek-flash ' +
      'status=done duration=2s files=2'
  );
});

test('computeReinjectKey is deterministic per job, revision and target session', () => {
  const job = makeDshJob('dsh-key', 'sess-key', 'C:\\ws');
  const first = computeReinjectKey(job);
  assert.equal(first, `${job.id}::${job.finished_at}::sess-key`);
  assert.equal(computeReinjectKey({ ...job }), first);
  assert.notEqual(computeReinjectKey({ ...job, finished_at: 'later' }), first);
  assert.notEqual(computeReinjectKey({ ...job, caller_session_id: 'other' }), first);

  const waiting = { ...job, reason: 'waiting_approval', workflow: { waiting_stage: 'build' } };
  assert.equal(computeReinjectKey(waiting), `${job.id}::waiting_approval:build::sess-key`);
  assert.equal(
    computeReinjectKey({ ...job, reason: 'waiting_approval', workflow: null }),
    `${job.id}::waiting_approval:1::sess-key`
  );
});

test('queueDshReportReinject queues DSH jobs once and keeps settled receipts', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    const job = makeDshJob('dsh-queue', 'sess-queue', repo);
    seedJob(repo, job);

    const on = { dshReportReinject: true };
    assert.equal(
      queueDshReportReinject(job, { config: { dshReportReinject: false }, root: repo }),
      null
    );
    assert.equal(queueDshReportReinject(job, { config: null, root: repo }), null);
    assert.equal(
      queueDshReportReinject({ ...job, caller_host: 'agy' }, { config: on, root: repo }),
      null
    );
    assert.equal(
      queueDshReportReinject({ ...job, caller_session_id: '   ' }, { config: on, root: repo }),
      null
    );

    const receipt = queueDshReportReinject(job, {
      config: on,
      root: repo,
      resultText: 'queued body',
    });
    assert.equal(receipt.status, 'pending');
    assert.equal(receipt.key, computeReinjectKey(job));
    assert.equal(receipt.target_session, 'sess-queue');
    assert.equal(receipt.event, 'done');
    assert.match(receipt.report, /^\[braid-report\]/u);
    assert.match(receipt.report, /queued body/u);

    const saved = readSavedJob(repo, job.id).report_reinject;
    assert.equal(saved.status, 'pending');
    assert.equal(saved.report, receipt.report);

    const settled = { ...readSavedJob(repo, job.id) };
    settled.report_reinject = { ...saved, status: 'delivered', delivered_at: saved.updated_at };
    const requeued = queueDshReportReinject(settled, {
      config: on,
      root: repo,
      resultText: 'other',
    });
    assert.equal(requeued.status, 'delivered');
    assert.equal(requeued.report, receipt.report);
  });
});

test('reconcile delivers a pending DSH report exactly once', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    clearRepoFamilyCaches();
    const job = makeDshJob('dsh-once', 'sess-once', repo);
    job.report_reinject = pendingReceipt(job, 'report body');
    seedJob(repo, job);

    const injected = [];
    const session = { injectMessage: async (payload) => injected.push(payload) };
    const sessions = new Map([['sess-once', session]]);
    const connCtx = { get: (name) => (name === 'sessions' ? sessions : null) };

    const first = await reconcileDshReportReinject({ connCtx, workspace: repo });
    assert.equal(first.delivered.length, 1);
    assert.equal(first.dropped.length, 0);
    assert.equal(injected.length, 1);
    assert.equal(injected[0].sessionId, 'sess-once');
    assert.equal(injected[0].session, session);
    assert.equal(injected[0].jobId, 'dsh-once');
    assert.equal(injected[0].key, job.report_reinject.key);
    assert.equal(injected[0].text, job.report_reinject.report);

    const settled = readSavedJob(repo, 'dsh-once').report_reinject;
    assert.equal(settled.status, 'delivered');
    assert.equal(settled.reason, null);
    assert.ok(settled.delivered_at);
    assert.equal(settled.key, job.report_reinject.key);
    assert.equal(settled.target_session, 'sess-once');
    assert.equal(settled.report, job.report_reinject.report);

    // A later sweep (fresh in-process ledger) must not deliver the same receipt twice.
    clearDshReportReinjectCache();
    const second = await reconcileDshReportReinject({ connCtx, workspace: repo });
    assert.deepEqual(second, { delivered: [], dropped: [] });
    assert.equal(injected.length, 1);
  });
});

test('concurrent sweeps never double-deliver the same key', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    const job = makeDshJob('dsh-race', 'sess-race', repo);
    job.report_reinject = pendingReceipt(job, 'race body');
    seedJob(repo, job);

    let calls = 0;
    const injectReport = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const connCtx = { get: () => new Map([['sess-race', {}]]) };
    const [a, b] = await Promise.all([
      reconcileDshReportReinject({ connCtx, workspace: repo, injectReport }),
      reconcileDshReportReinject({ connCtx, workspace: repo, injectReport }),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.delivered.length + b.delivered.length, 1);
  });
});

function connect(sessions, connection = { fetch: { register: () => () => {} } }) {
  let disconnect;
  applyDshPlugin({
    inject(deps, fn) {
      if (deps[0] !== 'connection') return;
      fn({
        connection,
        get: (name) => (name === 'sessions' ? sessions : null),
        effect(factory) {
          disconnect = factory();
        },
      });
    },
  });
  return disconnect;
}

async function waitForReceipt(repo, id, predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate(readSavedJob(repo, id)?.report_reinject)) {
    assert.ok(Date.now() < deadline, 'receipt expected for ' + id);
    await delay(20);
  }
}

test('DSH delivers without a board and reconciles on API recovery or reconnect', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const calls = [];
    const session = { injectMessage: ({ jobId }) => calls.push(jobId) };
    const sessions = new Map([
      ['a', session],
      ['b', {}],
    ]);
    const enqueue = (id, sid) => {
      const job = makeDshJob(id, sid, repo);
      seedJob(repo, job);
      queueDshReportReinject(job, { root: repo, config: { dshReportReinject: true } });
    };
    let disconnect = connect(sessions);
    const delivered = (receipt) => receipt?.status === 'delivered';
    try {
      await delay(50);
      enqueue('online', 'a');
      await waitForReceipt(repo, 'online', delivered);
      enqueue('deferred', 'b');
      await waitForReceipt(repo, 'deferred', (r) => r?.reason === 'host_api_unavailable');
      assert.deepEqual(calls, ['online']);
      sessions.set('b', session);
      await waitForReceipt(repo, 'deferred', delivered);
      disconnect();
      enqueue('offline', 'a');
      await delay(100);
      assert.equal(readSavedJob(repo, 'offline').report_reinject.status, 'pending');
      disconnect = connect(sessions, {});
      await waitForReceipt(repo, 'offline', delivered);
      assert.deepEqual(calls, ['online', 'deferred', 'offline']);
    } finally {
      disconnect();
    }
  });
});

test('old approvals and mismatched session receipts cannot affect a resumed flow', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeDshJob('resumed', 'origin', repo, {
      status: 'attention',
      reason: 'waiting_approval',
      workflow: { waiting_stage: 'build', execution_seq: 1 },
    });
    const next = { ...job, workflow: { ...job.workflow, execution_seq: 2 } };
    next.report_reinject = pendingReceipt(next, 'second');
    seedJob(repo, next);
    assert.notEqual(computeReinjectKey(job), computeReinjectKey(next));
    queueDshReportReinject(job, { root: repo, config: { dshReportReinject: true } });
    assert.equal(readSavedJob(repo, job.id).report_reinject.key, computeReinjectKey(next));
    updateState((state) => {
      state.jobs[0].report_reinject.target_session = 'other';
    }, repo);
    let calls = 0;
    await reconcileDshReportReinject({
      workspace: repo,
      injectReport: () => {
        calls += 1;
      },
    });
    assert.equal(calls, 0);
  });
});

test('a delayed acknowledgement cannot overwrite the next execution', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const job = makeDshJob('late', 'origin', repo, { workflow: { execution_seq: 1 } });
    job.report_reinject = pendingReceipt(job, 'first');
    seedJob(repo, job);
    const renewed = { ...job, workflow: { execution_seq: 2 } };
    renewed.report_reinject = pendingReceipt(renewed, 'second');
    await reconcileDshReportReinject({
      workspace: repo,
      injectReport: () =>
        updateState((state) => {
          state.jobs[0] = renewed;
        }, repo),
    });
    const current = readSavedJob(repo, job.id).report_reinject;
    assert.equal(current.status, 'pending');
    assert.equal(current.key, computeReinjectKey(renewed));
    const sent = [];
    await reconcileDshReportReinject({
      workspace: repo,
      injectReport: ({ text }) => sent.push(text),
    });
    assert.deepEqual(sent, [renewed.report_reinject.report]);
  });
});

test('DSH keeps absent sessions pending and records ambiguous outcomes', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    const closedJob = makeDshJob('dsh-closed', 'sess-gone', repo);
    closedJob.report_reinject = pendingReceipt(closedJob, 'closed body');
    seedJob(repo, closedJob);
    const closed = await reconcileDshReportReinject({
      connCtx: { get: () => new Map() },
      workspace: repo,
    });
    assert.equal(closed.dropped.length, 0);
    assert.equal(readSavedJob(repo, 'dsh-closed').report_reinject.status, 'pending');

    clearDshReportReinjectCache();
    const noHostJob = makeDshJob('dsh-nohost', 'sess-nohost', repo);
    noHostJob.report_reinject = pendingReceipt(noHostJob, 'no host body');
    seedJob(repo, noHostJob);
    const noHost = await reconcileDshReportReinject({ workspace: repo });
    assert.equal(noHost.dropped.length, 0);
    assert.equal(readSavedJob(repo, 'dsh-nohost').report_reinject.reason, 'host_api_unavailable');
    assert.equal(readSavedJob(repo, 'dsh-nohost').report_reinject.status, 'pending');

    clearDshReportReinjectCache();
    const throwingJob = makeDshJob('dsh-throw', 'sess-throw', repo);
    throwingJob.report_reinject = pendingReceipt(throwingJob, 'throw body');
    seedJob(repo, throwingJob);
    const thrown = await reconcileDshReportReinject({
      workspace: repo,
      connCtx: { get: () => new Map([['sess-throw', {}]]) },
      injectReport: async () => {
        throw new Error(`inject exploded ${API_KEY}`);
      },
    });
    assert.equal(thrown.unknown.length, 1);
    assert.match(thrown.unknown[0].reason, /inject exploded/u);
    assert.ok(!thrown.unknown[0].reason.includes(API_KEY));
    assert.equal(readSavedJob(repo, 'dsh-throw').report_reinject.reason, thrown.unknown[0].reason);

    // A non-DSH job never enters the sweep.
    clearDshReportReinjectCache();
    const agyJob = makeDshJob('agy-skip', 'sess-agy', repo, {
      target: 'agy',
      caller_host: 'agy',
    });
    agyJob.report_reinject = pendingReceipt(agyJob, 'agy body');
    seedJob(repo, agyJob);
    const agy = await reconcileDshReportReinject({
      connCtx: { get: () => new Map([['sess-agy', {}]]) },
      workspace: repo,
      injectReport: async () => {
        throw new Error('must not run');
      },
    });
    assert.deepEqual(agy.delivered, []);
    assert.deepEqual(agy.dropped, []);
    assert.deepEqual(agy.pending.map((receipt) => receipt.job_id).sort(), [
      'dsh-closed',
      'dsh-nohost',
    ]);
  });
});

test('board rows carry compact receipts while detail keeps the full report', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    clearRepoFamilyCaches();
    const at = new Date().toISOString();
    const job = makeDshJob('dsh-board', 'sess-board', repo);
    job.report_reinject = {
      key: 'dsh-board::k::sess-board',
      job_id: 'dsh-board',
      target_session: 'sess-board',
      event: 'done',
      status: 'delivered',
      reason: null,
      updated_at: at,
      delivered_at: at,
      report: '[braid-report] full report text',
    };
    job.callback_receipts = [
      { kind: 'webhook', status: 'delivered', status_code: 200, event: 'done', at },
      { kind: 'command', status: 'failed', exit_code: 2, error: 'exit 2', event: 'done', at },
    ];
    seedJob(repo, job);

    const board = listWorkspaceBoard(repo);
    const item = board.jobs.find((entry) => entry.id === 'dsh-board');
    assert.deepEqual(item.report_reinject, {
      key: 'dsh-board::k::sess-board',
      target_session: 'sess-board',
      status: 'delivered',
      reason: null,
      updated_at: at,
      delivered_at: at,
    });
    assert.equal(item.report_reinject.report, undefined);
    const { revision, ...summary } = item.callback_receipts;
    assert.ok(revision);
    assert.deepEqual(summary, {
      count: 2,
      delivered: 1,
      failed: 1,
      status: 'partial',
    });

    const detail = readBoardJobDetail(repo, 'dsh-board');
    assert.equal(detail.ok, true);
    assert.equal(detail.report_reinject.report, '[braid-report] full report text');
    assert.equal(detail.report_reinject.status, 'delivered');
    assert.equal(detail.callback_receipts.length, 2);
    assert.equal(detail.callback_receipts[1].kind, 'command');
    assert.equal(path.basename(detail.workspace), path.basename(repo));
  });
});

test('watchDshReportReinject caps retries with backoff and resumes on a new signal', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    const job = makeDshJob('dsh-cap', 'sess-cap', repo);
    seedJob(repo, job);
    queueDshReportReinject(job, { root: repo, config: { dshReportReinject: true } });

    let lookups = 0;
    const delivered = [];
    const sessions = new Map();
    const connCtx = {
      get: (name) => {
        if (name !== 'sessions') return null;
        lookups += 1;
        return sessions;
      },
    };
    const stop = watchDshReportReinject(connCtx, {
      baseRetryMs: 25,
      maxRetryMs: 60,
      maxRetries: 2,
    });
    try {
      await delay(220);
      // 1 initial sweep + 2 capped retries; must stop polling an absent session.
      assert.equal(lookups, 3);
      await delay(120);
      assert.equal(lookups, 3);

      // A new completion signal resets backoff and reconciles once the session returns.
      sessions.set('sess-cap', { injectMessage: ({ jobId }) => delivered.push(jobId) });
      const second = makeDshJob('dsh-cap-2', 'sess-cap', repo);
      seedJob(repo, second);
      queueDshReportReinject(second, { root: repo, config: { dshReportReinject: true } });
      await waitForReceipt(repo, 'dsh-cap', (r) => r?.status === 'delivered');
      await waitForReceipt(repo, 'dsh-cap-2', (r) => r?.status === 'delivered');
      assert.deepEqual(delivered.sort(), ['dsh-cap', 'dsh-cap-2']);
    } finally {
      stop();
    }
  });
});
