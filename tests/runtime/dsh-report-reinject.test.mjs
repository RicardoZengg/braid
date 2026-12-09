import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildDshCompletionReport,
  clearDshReportReinjectCache,
  computeReinjectKey,
  queueDshReportReinject,
  reconcileDshReportReinject,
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

test('reconcile marks dropped receipts visibly with their reason', async () => {
  await withTempWorkspace(async ({ repo }) => {
    clearDshReportReinjectCache();
    const closedJob = makeDshJob('dsh-closed', 'sess-gone', repo);
    closedJob.report_reinject = pendingReceipt(closedJob, 'closed body');
    seedJob(repo, closedJob);
    const closed = await reconcileDshReportReinject({
      connCtx: { get: () => new Map() },
      workspace: repo,
    });
    assert.equal(closed.dropped.length, 1);
    assert.equal(closed.dropped[0].status, 'dropped');
    assert.equal(closed.dropped[0].reason, 'session_closed');
    assert.equal(readSavedJob(repo, 'dsh-closed').report_reinject.reason, 'session_closed');

    clearDshReportReinjectCache();
    const noHostJob = makeDshJob('dsh-nohost', 'sess-nohost', repo);
    noHostJob.report_reinject = pendingReceipt(noHostJob, 'no host body');
    seedJob(repo, noHostJob);
    const noHost = await reconcileDshReportReinject({ workspace: repo });
    assert.equal(noHost.dropped.length, 1);
    assert.equal(noHost.dropped[0].reason, 'host_api_unavailable');
    assert.equal(readSavedJob(repo, 'dsh-nohost').report_reinject.status, 'dropped');

    clearDshReportReinjectCache();
    const throwingJob = makeDshJob('dsh-throw', 'sess-throw', repo);
    throwingJob.report_reinject = pendingReceipt(throwingJob, 'throw body');
    seedJob(repo, throwingJob);
    const thrown = await reconcileDshReportReinject({
      workspace: repo,
      injectReport: async () => {
        throw new Error(`inject exploded ${API_KEY}`);
      },
    });
    assert.equal(thrown.dropped.length, 1);
    assert.match(thrown.dropped[0].reason, /inject exploded/u);
    assert.ok(!thrown.dropped[0].reason.includes(API_KEY));
    assert.equal(readSavedJob(repo, 'dsh-throw').report_reinject.reason, thrown.dropped[0].reason);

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
    assert.deepEqual(agy, { delivered: [], dropped: [] });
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
    assert.deepEqual(item.callback_receipts, {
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
