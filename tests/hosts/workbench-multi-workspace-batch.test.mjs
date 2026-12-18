import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { updateState } from '../../src/job-store.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import {
  buildSessionTree,
  normalizeSessionNote,
  readSessionNotes,
  saveSessionNote,
} from '../../src/session-tree.mjs';

const CLOUD = '/repo/dsjgch-cloud';
const BACKEND = '/repo/dsjgch-cloud/gchgz-backend';

function makeJob(id, extra = {}) {
  return {
    id,
    target: 'agy',
    status: 'done',
    model: 'gemini-4-neon',
    effort: 'low',
    started_at: '2026-12-06T01:00:00Z',
    finished_at: '2026-12-06T01:10:00Z',
    ...extra,
  };
}

function createFixture() {
  const state = { detailCalls: [], archiveCalls: [], deleteCalls: [] };
  const cloudJob = makeJob('cloud-done-1', {
    prompt_preview: 'Ship the cloud shell',
    caller_host: 'agy',
    caller_session_id: 'sess-cloud',
    caller_session_title: 'Cloud shell',
    workspace_root: CLOUD,
  });
  const backendJob = makeJob('backend-done-1', {
    prompt_preview: 'Build the backend',
    caller_host: 'agy',
    caller_session_id: 'sess-backend',
    caller_session_title: 'Backend repo',
    workspace_root: BACKEND,
    finished_at: '2026-12-06T02:10:00Z',
  });
  const adapter = {
    host: 'agy',
    getInitialState: () => ({ workspaceLabel: CLOUD, sessionId: 'sess-cloud' }),
    fetchBoard: async () => ({
      workspace: CLOUD,
      trajectory_id: 'traj-cloud',
      project: { name: 'dsjgch-cloud' },
      session_titles: {},
      jobs: [cloudJob],
    }),
    listTrajectories: async () => ({
      ok: true,
      trajectories: [
        { id: 'traj-cloud', workspace_root: CLOUD, is_active: true, total: 1 },
        { id: 'traj-backend', workspace_root: BACKEND, is_active: false, total: 1 },
        { id: 'traj-empty', workspace_root: '/repo/empty', is_active: false, total: 0 },
      ],
    }),
    fetchTrajectoryJobs: async (trajectoryId) => {
      if (trajectoryId === 'traj-backend') {
        return {
          ok: true,
          workspace: BACKEND,
          project: { name: 'gchgz-backend' },
          jobs: [Object.assign({}, backendJob, { trajectory_id: 'traj-backend' })],
        };
      }
      return {
        ok: true,
        workspace: CLOUD,
        project: { name: 'dsjgch-cloud' },
        jobs: [Object.assign({}, cloudJob, { trajectory_id: 'traj-cloud' })],
      };
    },
    fetchDetail: async (id, opts) => {
      state.detailCalls.push({ id, opts: opts || {} });
      const job = id === backendJob.id ? backendJob : cloudJob;
      return { ok: true, job_id: id, job, prompt: 'p', result_text: 'r' };
    },
    fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
    archiveJobs: async (opts) => {
      state.archiveCalls.push(opts);
      return { ok: true, updated: opts.ids };
    },
    deleteJobs: async (opts) => {
      state.deleteCalls.push(opts);
      return { ok: true, deleted: opts.ids };
    },
  };
  return { adapter, cloudJob, backendJob, state };
}

test('primary cards and details are usable before a slow trajectory returns', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state, cloudJob } = createFixture();
    const fetchJobs = adapter.fetchTrajectoryJobs;
    const fetchDetail = adapter.fetchDetail;
    let finishDetail;
    adapter.fetchDetail = async (...args) => {
      const detail = await fetchDetail(...args);
      await new Promise((resolve) => {
        finishDetail = resolve;
      });
      return detail;
    };
    const pending = [];
    adapter.fetchTrajectoryJobs = (id) =>
      new Promise((resolve) => {
        pending.push({ id, finish: () => resolve(fetchJobs(id)) });
      });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const card = container.querySelector('.braid-wb-card');
    assert.ok(card, 'the first card mounts while the other workspace is pending');
    card.click();
    const scroll = container.querySelector('.braid-wb-list-scroll');
    scroll.scrollTop = 40;
    assert.deepEqual(
      pending.map(({ id }) => id),
      ['traj-backend']
    );
    assert.equal(state.detailCalls[0].id, cloudJob.id);
    pending[0].finish();
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 2);
    assert.equal(container.querySelector('.braid-wb-card.is-selected').dataset.jobId, cloudJob.id);
    assert.equal(scroll.scrollTop, 40);
    assert.equal(state.detailCalls.length, 1);
    finishDetail();
    await flushMicrotasks();
    assert.ok(container.querySelector('.braid-msg-user-wrap'));
    wb.destroy();
  });
});

test('project search separates same-name sessions and keeps worktree flags', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, backendJob } = createFixture();
    cloudJob.caller_session_title = backendJob.caller_session_title = 'Shared title';
    const fetchBoard = adapter.fetchBoard;
    const thread = { ...cloudJob, head_job_id: cloudJob.id, worktree_status: 'missing' };
    adapter.fetchBoard = async () => ({
      ...(await fetchBoard()),
      session_tree: { sessions: [{ key: 'cloud', title: 'Shared title', threads: [thread] }] },
    });
    const fetchJobs = adapter.fetchTrajectoryJobs;
    adapter.fetchTrajectoryJobs = async (id) => ({
      ...(await fetchJobs(id)),
      session_tree: {
        sessions: [
          {
            key: 'backend',
            title: 'Shared title',
            threads: [{ ...backendJob, head_job_id: backendJob.id, needs_cleanup: true }],
          },
        ],
      },
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.equal(container.querySelectorAll('.braid-wb-card').length, 2);
    for (const card of container.querySelectorAll('.braid-wb-card')) {
      assert.ok(card.querySelector('.braid-pill-tag'));
    }
    const input = container.querySelector('.braid-wb-search');
    input.value = '  GCHGZ-BACKEND ';
    input.emit('input', { target: input });
    assert.deepEqual(
      container.querySelectorAll('.braid-wb-card').map((node) => node.dataset.jobId),
      [backendJob.id]
    );
    wb.destroy();
  });
});

test('board preferences notify once and locating a moved task keeps its detail', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, state } = createFixture();
    const notices = [];
    const previous = globalThis.Notification;
    globalThis.Notification = class {
      static permission = 'granted';
      constructor(title) {
        notices.push(title);
      }
    };
    const fetchBoard = adapter.fetchBoard;
    adapter.fetchBoard = async () => ({ ...(await fetchBoard()), ui: { notifyOnFinish: true } });
    cloudJob.status = 'running';
    const wb = BraidBoard.mountWorkbench(container, adapter);
    try {
      await flushMicrotasks();
      container.querySelector('[data-wb-nav="tasks"]').click();
      await flushMicrotasks();
      cloudJob.status = 'done';
      wb.refresh();
      await flushMicrotasks();
      wb.refresh();
      await flushMicrotasks();
      assert.equal(notices.length, 1);
      for (const permission of ['denied', 'default']) {
        globalThis.Notification.permission = permission;
        cloudJob.status = 'running';
        wb.refresh();
        await flushMicrotasks();
        cloudJob.status = 'done';
        wb.refresh();
        await flushMicrotasks();
        assert.equal(notices.length, 1);
      }
      const detail = container.querySelector('.braid-ins-main');
      const reads = state.detailCalls.length;
      container.querySelector('[data-action="locate-task"]').click();
      assert.equal(
        container.querySelector('.braid-wb-card.is-selected').dataset.jobId,
        cloudJob.id
      );
      assert.equal(container.querySelector('.braid-ins-main'), detail);
      assert.equal(state.detailCalls.length, reads);
    } finally {
      if (previous === undefined) delete globalThis.Notification;
      else globalThis.Notification = previous;
      wb.destroy();
    }
  });
});

test('late reinjection and channel receipts update the open detail without SSE', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, state } = createFixture();
    cloudJob.report_reinject = { status: 'pending' };
    const fetchDetail = adapter.fetchDetail;
    adapter.fetchDetail = async (...args) => ({
      ...(await fetchDetail(...args)),
      report_reinject: cloudJob.report_reinject,
      callback_receipts: cloudJob.callback_receipts,
    });
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-reinject-status="pending"]'));
    cloudJob.report_reinject = { status: 'delivered' };
    cloudJob.callback_receipts = [
      { kind: 'webhook', status: 'failed', status_code: 500 },
      { kind: 'command', status: 'delivered', exit_code: 0 },
    ];
    wb.refresh();
    await flushMicrotasks();
    assert.equal(state.detailCalls.length, 2);
    assert.ok(container.querySelector('[data-reinject-status="delivered"]'));
    assert.match(collectText(container.querySelector('[data-callback-status="partial"]')), /1\/2/u);
    assert.match(collectText(container), /HTTP 500/u);
    assert.match(collectText(container), /exit 0/u);
    for (const status of ['pending', 'unknown']) {
      cloudJob.callback_receipts = [{ kind: 'webhook', status }];
      wb.refresh();
      await flushMicrotasks();
      assert.ok(container.querySelector('[data-callback-status="' + status + '"]'));
    }
    wb.destroy();
  });
});

test('sidebar board reloads expanded detail on late delivery receipts without SSE', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, state } = createFixture();
    cloudJob.caller_match = true;
    cloudJob.report_reinject = { status: 'pending' };
    cloudJob.callback_receipts = [{ kind: 'webhook', status: 'pending' }];
    const fetchBoard = adapter.fetchBoard;
    adapter.fetchBoard = async () => ({ ...(await fetchBoard()), jobs: [{ ...cloudJob }] });
    const fetchDetail = adapter.fetchDetail;
    adapter.fetchDetail = async (...args) => ({
      ...(await fetchDetail(...args)),
      report_reinject: cloudJob.report_reinject,
      callback_receipts: cloudJob.callback_receipts,
    });
    const inst = BraidBoard.mount(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-task-summary').click();
    await flushMicrotasks();
    assert.equal(state.detailCalls.length, 1);
    cloudJob.report_reinject = { status: 'delivered' };
    cloudJob.callback_receipts = [
      { kind: 'webhook', status: 'failed', status_code: 500 },
      { kind: 'command', status: 'delivered', exit_code: 0 },
    ];
    inst.refresh();
    await flushMicrotasks();
    assert.equal(state.detailCalls.length, 2);
    inst.destroy();
  });
});

test('reopening a thread restores the chosen turn after workspace and search changes', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, backendJob, state } = createFixture();
    const first = { ...cloudJob, id: 'cloud-old', started_at: '2026-12-06T00:50:00Z' };
    cloudJob.continued_from = first.id;
    const fetchBoard = adapter.fetchBoard;
    adapter.fetchBoard = async () => ({ ...(await fetchBoard()), jobs: [cloudJob, first] });
    const fetchDetail = adapter.fetchDetail;
    adapter.fetchDetail = async (id, opts) => {
      const detail = await fetchDetail(id, opts);
      if (id === backendJob.id) return detail;
      return {
        ...detail,
        job: id === first.id ? first : cloudJob,
        thread_turns: [first, cloudJob],
      };
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('.braid-turn-chip').click();
    await flushMicrotasks();
    const search = container.querySelector('.braid-wb-search');
    search.value = 'gchgz-backend';
    search.emit('input', { target: search });
    container.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    assert.equal(state.detailCalls.at(-1).id, backendJob.id);
    search.value = '';
    search.emit('input', { target: search });
    wb.refresh();
    await flushMicrotasks();
    container.querySelector('[data-job-id="cloud-done-1"]').click();
    await flushMicrotasks();
    assert.equal(state.detailCalls.at(-1).id, first.id);
    assert.equal(state.detailCalls.at(-1).opts.trajectoryId, 'traj-cloud');
    wb.destroy();
  });
});

test('workbench renders a two-level workspace tree with the active workspace first', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = createFixture();
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    const groups = container.querySelectorAll('.braid-tree-ws');
    assert.equal(groups.length, 2, 'a trajectory with zero jobs never renders a group');
    assert.equal(groups[0].dataset.workspaceGroup, 'traj-cloud');
    assert.equal(groups[1].dataset.workspaceGroup, 'traj-backend');
    assert.match(collectText(groups[0]), /dsjgch-cloud/u);
    assert.ok(groups[0].querySelector('.braid-tree-ws-active'), 'the active workspace is badged');
    assert.equal(groups[1].querySelectorAll('.braid-wb-card').length, 1);

    assert.ok(
      container.querySelector('[data-parent-session="traj-cloud::agy:sess-cloud"]'),
      'session keys are namespaced per workspace'
    );
    assert.ok(container.querySelector('[data-parent-session="traj-backend::agy:sess-backend"]'));
    assert.match(
      collectText(container.querySelector('.braid-wb-tree-ws')),
      /工作区 · 2|Workspace · 2/u,
      'the tree header summarizes every workspace'
    );

    groups[1].querySelector('.braid-tree-ws-hdr').click();
    await flushMicrotasks();
    const collapsed = container.querySelector('[data-workspace-group="traj-backend"]');
    assert.ok(collapsed, 'a collapsed workspace keeps its header');
    assert.equal(collapsed.querySelectorAll('.braid-wb-card').length, 0);
    wb.destroy();
  });
});

test('a card from another workspace reads and archives through its own trajectory', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createFixture();
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    const backendGroup = container.querySelector('[data-workspace-group="traj-backend"]');
    backendGroup.querySelector('.braid-wb-card').click();
    await flushMicrotasks();
    assert.equal(state.detailCalls.at(-1).opts.trajectoryId, 'traj-backend');

    container.querySelector('[data-action="archive-job"]').click();
    await flushMicrotasks();
    assert.deepEqual(state.archiveCalls.at(-1).ids, ['backend-done-1']);
    assert.equal(state.archiveCalls.at(-1).trajectoryId, 'traj-backend');
    wb.destroy();
  });
});

test('a transient trajectory board failure keeps its workspace alive', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter } = createFixture();
    const realFetchBoard = adapter.fetchTrajectoryJobs;
    const realList = adapter.listTrajectories;
    let failBoard = false;
    let failList = false;
    adapter.fetchTrajectoryJobs = async (trajectoryId) => {
      if (failBoard && trajectoryId === 'traj-backend') return { ok: false, error: 'ECONNRESET' };
      return realFetchBoard(trajectoryId);
    };
    adapter.listTrajectories = async () => {
      if (failList) return { ok: false, error: 'timeout' };
      return realList();
    };

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-workspace-group="traj-backend"]'));

    // One transient per-trajectory failure keeps the last good board (and its cards) mounted.
    failBoard = true;
    wb.refresh();
    await flushMicrotasks();
    const kept = container.querySelector('[data-workspace-group="traj-backend"]');
    assert.ok(kept, 'a transient trajectory:jobs failure must not blank the workspace');
    assert.equal(kept.querySelectorAll('.braid-wb-card').length, 1);

    // A transient list failure keeps the whole workspace list instead of returning [].
    failList = true;
    wb.refresh();
    await flushMicrotasks();
    assert.ok(container.querySelector('[data-workspace-group="traj-backend"]'));
    assert.ok(container.querySelector('[data-workspace-group="traj-cloud"]'));
    failList = false;
    failBoard = false;

    // A real deletion still lands: the trajectory is gone from a successful list.
    adapter.listTrajectories = async () => ({
      ok: true,
      trajectories: [{ id: 'traj-cloud', workspace_root: CLOUD, is_active: true, total: 1 }],
    });
    wb.refresh();
    await flushMicrotasks();
    assert.equal(container.querySelector('[data-workspace-group="traj-backend"]'), null);

    // Coming back with no cached snapshot: a deleted workspace never resurrects from the cache.
    adapter.listTrajectories = realList;
    failBoard = true;
    wb.refresh();
    await flushMicrotasks();
    assert.equal(
      container.querySelector('[data-workspace-group="traj-backend"]'),
      null,
      'the deleted trajectory left no stale snapshot behind'
    );
    wb.destroy();
  });
});

test('the batch bar paints labels up front and deletes per trajectory', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, state } = createFixture();
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    container.querySelector('[data-action="toggle-batch-select"]').click();
    await flushMicrotasks();
    const bar = container.querySelector('.braid-wb-batch-bar');
    assert.ok(bar, 'the batch bar mounts inline above the tree');
    const selectAll = bar.querySelector('[data-action="wb-batch-select-all"]');
    const archiveBtn = bar.querySelector('[data-action="wb-batch-archive"]');
    const deleteBtn = bar.querySelector('[data-action="wb-batch-delete"]');
    assert.ok(selectAll && archiveBtn && deleteBtn);
    assert.match(collectText(selectAll), /全选|Select all/u);
    assert.match(collectText(selectAll), /0\/2/u, 'the counter shows selected/total');
    assert.match(collectText(archiveBtn), /归档 \(0\)|Archive \(0\)/u);
    assert.equal(archiveBtn.disabled, true, 'nothing selected disables archive');
    assert.equal(deleteBtn.disabled, true, 'nothing selected disables delete');
    assert.match(collectText(deleteBtn).trim(), /批量删除|Delete selected/u);

    selectAll.click();
    await flushMicrotasks();
    assert.match(
      collectText(container.querySelector('[data-action="wb-batch-select-all"]')),
      /2\/2/u
    );
    assert.equal(container.querySelector('[data-action="wb-batch-archive"]').disabled, false);

    container.querySelector('[data-action="wb-batch-delete"]').click();
    await flushMicrotasks();
    assert.match(
      collectText(container.querySelector('[data-action="wb-batch-delete"]')),
      /确认删除|Confirm/u
    );
    assert.equal(state.deleteCalls.length, 0, 'the first click only arms the confirm state');

    // Re-checking a row disarms the pending delete.
    container
      .querySelector('[data-workspace-group="traj-cloud"]')
      .querySelector('.braid-wb-card')
      .click();
    await flushMicrotasks();
    assert.doesNotMatch(
      collectText(container.querySelector('[data-action="wb-batch-delete"]')),
      /确认删除|Confirm/u
    );

    container.querySelector('[data-action="wb-batch-select-all"]').click();
    await flushMicrotasks();
    container.querySelector('[data-action="wb-batch-delete"]').click();
    await flushMicrotasks();
    container.querySelector('[data-action="wb-batch-delete"]').click();
    await flushMicrotasks();

    assert.equal(state.deleteCalls.length, 2, 'one delete call per workspace bucket');
    assert.deepEqual(state.deleteCalls.map((call) => [call.trajectoryId, call.ids]).sort(), [
      ['traj-backend', ['backend-done-1']],
      ['traj-cloud', ['cloud-done-1']],
    ]);
    assert.equal(
      state.deleteCalls.every(
        (call) => call.includeThread === true && call.cancelRunning === false
      ),
      true,
      'batch delete keeps the safe no-cancel default'
    );
    wb.destroy();
  });
});

test('workspace refresh keeps at most three trajectory fetches in flight', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const ids = ['traj-cloud', 'traj-one', 'traj-two', 'traj-backend', 'traj-three', 'traj-four'];
    const order = [];
    let inFlight = 0;
    let peak = 0;
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: CLOUD, sessionId: 'sess-cloud' }),
      fetchBoard: async () => {
        const job = makeJob('cloud-done-1', {
          caller_host: 'agy',
          caller_session_id: 'sess-cloud',
          workspace_root: CLOUD,
        });
        return {
          workspace: CLOUD,
          trajectory_id: 'traj-cloud',
          project: { name: 'dsjgch-cloud' },
          session_titles: {},
          jobs: [job],
        };
      },
      listTrajectories: async () => ({
        ok: true,
        trajectories: ids.map((id) => ({
          id,
          workspace_root: `/repo/${id}`,
          is_active: id === 'traj-cloud',
          total: 1,
        })),
      }),
      // Both an await gap and the counters are what prove the pool is bounded.
      fetchTrajectoryJobs: async (trajectoryId) => {
        order.push(trajectoryId);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight -= 1;
        const job = makeJob(`${trajectoryId}-job`, {
          caller_host: 'agy',
          caller_session_id: `sess-${trajectoryId}`,
          workspace_root: `/repo/${trajectoryId}`,
          trajectory_id: trajectoryId,
        });
        return {
          ok: true,
          workspace: `/repo/${trajectoryId}`,
          project: { name: trajectoryId },
          jobs: [job],
        };
      },
      fetchDetail: async (id) => ({ ok: true, job_id: id, job: makeJob(id), prompt: 'p' }),
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
    };

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    // Select a card in a non-active workspace: it leads the next wave.
    container
      .querySelector('[data-workspace-group="traj-backend"]')
      .querySelector('.braid-wb-card')
      .click();
    await flushMicrotasks();
    order.length = 0;
    peak = 0;

    wb.refresh();
    await flushMicrotasks();

    assert.equal(order[0], 'traj-backend');
    assert.deepEqual(order.slice().sort(), ids.slice(1).sort(), 'the primary board is reused');
    assert.equal(peak, 3, 'never more than three trajectory:jobs requests in flight');
    wb.destroy();
  });
});

test('Inspector delete failures, trajectory reset, and empty prompt fallback', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const detailCalls = [];
    let deleteResult = {
      ok: true,
      deleted: [],
      skipped_running: [{ id: 'flow_dup_1', status: 'running' }],
    };
    const jobA = {
      id: 'flow_dup_1',
      target: 'flow',
      status: 'error',
      model: 'default',
      trajectory_id: 'traj-a',
      started_at: '2026-12-10T10:00:00Z',
      prompt_preview: '',
    };
    const jobB = { ...jobA, trajectory_id: 'traj-b' };
    let currentJobs = [jobA];
    const adapter = {
      host: 'agy',
      fetchBoard: async () => ({
        workspace: '/ws',
        trajectory_id: currentJobs[0].trajectory_id,
        jobs: currentJobs,
        session_titles: {},
      }),
      fetchDetail: async (id, opts) => {
        detailCalls.push({ id, traj: opts?.trajectoryId || null });
        const isB = opts?.trajectoryId === 'traj-b';
        return {
          ok: true,
          job_id: id,
          job: isB ? jobB : jobA,
          prompt: isB ? 'Second trajectory prompt' : '',
          result_text: '',
          timeline: { items: [], total_tool_calls: 0, byte_offset: 0 },
        };
      },
      fetchDiff: async () => ({ ok: true, is_git: true, files: [], diff: '' }),
      deleteJobs: async () => deleteResult,
    };
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    await flushMicrotasks();

    const promptBody = container.querySelector('.braid-msg-user-body');
    assert.ok(promptBody, 'prompt bubble must mount');
    assert.equal(
      collectText(promptBody).trim(),
      'flow_dup_1',
      'loaded empty prompt must fall back to job id instead of staying on loading text'
    );

    const delBtn = container.querySelector('[data-action="delete-job"]');
    assert.ok(delBtn, 'inspector delete button must mount');
    delBtn.click();
    await flushMicrotasks();
    container.querySelector('[data-action="delete-job"]').click();
    await flushMicrotasks();
    assert.ok(
      globalThis.document.body.querySelector('.braid-toast-error'),
      'empty deleted list with skipped_running must surface an error toast'
    );

    deleteResult = { ok: true, deleted: ['flow_dup_1'], skipped_running: [] };
    currentJobs = [jobB];
    container.querySelector('[data-action="delete-job"]').click();
    await flushMicrotasks();
    container.querySelector('[data-action="delete-job"]').click();
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.ok(
      detailCalls.some((c) => c.traj === 'traj-a') && detailCalls.some((c) => c.traj === 'traj-b'),
      `expected detail fetch for both trajectories, got ${JSON.stringify(detailCalls)}`
    );
    assert.match(collectText(container.querySelector('.braid-msg-user-body')), /Second trajectory/);
    wb.destroy();
  });
});

test('P1-06 workbench: dispatch entry, grouped nav, turns, followup meta and empty', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, backendJob } = createFixture();
    const firstTurn = {
      ...cloudJob,
      id: 'cloud-turn-1',
      prompt_preview: 'Initial turn',
      started_at: '2026-12-06T00:50:00Z',
    };
    cloudJob.continued_from = firstTurn.id;
    cloudJob.conversation_id = 'conv-cloud-1';
    cloudJob.readonly = true;
    const dispatchCalls = [];
    adapter.openDispatch = (payload) => {
      dispatchCalls.push(payload);
      return true;
    };
    const origFetch = adapter.fetchBoard;
    adapter.fetchBoard = async () => ({
      ...(await origFetch()),
      jobs: [cloudJob, firstTurn],
    });
    const origDetail = adapter.fetchDetail;
    adapter.fetchDetail = async (id, opts) => ({
      ...(await origDetail(id, opts)),
      job: id === firstTurn.id ? firstTurn : cloudJob,
      thread_turns: [firstTurn, cloudJob],
      verification: { ok: true, exit_code: 0 },
      report_reinject: { status: 'delivered' },
    });

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();

    // Sidebar grouped nav & new-delegation entry
    const newBtn = container.querySelector('[data-action="new-delegation"]');
    assert.ok(newBtn, 'workbench sidebar exposes new-delegation button');
    newBtn.click();
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].source, 'workbench');
    assert.ok(container.querySelector('[data-wb-nav-group="tasks"]'));
    assert.ok(container.querySelector('[data-wb-nav-group="system"]'));

    // Multi-turn expansion inside thread card
    const toggleTurns = container.querySelector('[data-action="toggle-turns"]');
    assert.ok(toggleTurns, 'multi-turn card exposes toggle-turns button');
    toggleTurns.click();
    const turnRows = container.querySelectorAll('.braid-wb-turn[data-wb-turn]');
    assert.equal(turnRows.length, 2);
    turnRows[0].click();
    await flushMicrotasks();

    // Follow-up bar metadata pills & result summary strip
    assert.ok(container.querySelector('[data-followup-target]'));
    assert.ok(container.querySelector('[data-followup-model]'));
    assert.ok(container.querySelector('[data-followup-permission]'));
    assert.ok(container.querySelector('[data-result-summary="true"]'));

    // Keep scrollTop & search across archive refresh
    const scrollBox = container.querySelector('.braid-wb-list-scroll');
    scrollBox.scrollTop = 42;
    const search = container.querySelector('.braid-wb-search');
    search.value = 'backend';
    search.emit('input', { target: search });
    wb.refresh();
    await flushMicrotasks();
    assert.equal(search.value, 'backend');
    assert.equal(scrollBox.scrollTop, 42);
    assert.equal(
      container.querySelectorAll('.braid-wb-card').map((n) => n.dataset.jobId)[0],
      backendJob.id
    );

    // Empty nav view offers action buttons
    search.value = '';
    search.emit('input', { target: search });
    container.querySelector('[data-wb-nav="ledger"]').click();
    await flushMicrotasks();
    const emptyBox = container.querySelector('.braid-wb-empty');
    assert.ok(emptyBox && emptyBox.querySelector('[data-action="new-delegation"]'));
    wb.destroy();
  });
});

test('P1-07 sidebar: state actions, scroll preservation and cross-window archive', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const runningJob = makeJob('sb-run-1', {
      status: 'running',
      caller_match: true,
      caller_host: 'agy',
      caller_session_id: 'sess-sync',
      prompt_preview: 'Long running title that should remain readable in narrow sidebar cards',
      live_state: 'running_tool',
      active_tool: 'read_file',
    });
    const doneJob = makeJob('sb-done-1', {
      status: 'done',
      caller_match: true,
      caller_host: 'agy',
      caller_session_id: 'sess-sync',
      conversation_id: 'conv-done-1',
      prompt_preview: 'Finished task with receipts',
      verification: { ok: true, exit_code: 0 },
      report_reinject: { status: 'delivered' },
    });
    const errJob = makeJob('sb-err-1', {
      status: 'error',
      caller_match: true,
      caller_host: 'agy',
      caller_session_id: 'sess-sync',
      prompt_preview: 'Failed task needing recovery',
    });
    const calls = { dispatch: 0, restart: [], handoff: [], cancel: [], archive: [] };
    let jobs = [runningJob, doneJob, errJob];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: CLOUD, sessionId: 'sess-sync' }),
      fetchBoard: async () => ({
        workspace: CLOUD,
        trajectory_id: 'traj-sync',
        caller_session_id: 'sess-sync',
        project: { name: 'dsjgch-cloud' },
        jobs: jobs.map((j) => ({ ...j })),
      }),
      listTrajectories: async () => ({
        ok: true,
        trajectories: [{ id: 'traj-sync', workspace_root: CLOUD, is_active: true, total: 3 }],
      }),
      fetchDetail: async (id) => ({
        ok: true,
        job_id: id,
        job: jobs.find((j) => j.id === id) || doneJob,
        prompt: 'prompt',
        result_text: 'result text',
      }),
      openDispatch: () => {
        calls.dispatch += 1;
        return true;
      },
      cancelJob: async (id) => {
        calls.cancel.push(id);
        return { ok: true };
      },
      restartJob: async (opts) => {
        calls.restart.push(opts);
        return { ok: true };
      },
      handoffJob: async (opts) => {
        calls.handoff.push(opts);
        return { ok: true };
      },
      archiveJobs: async (opts) => {
        calls.archive.push(opts);
        const ids = new Set(opts.ids || []);
        jobs = jobs.map((j) => (ids.has(j.id) ? { ...j, archived_at: '2026-12-16T09:00:00Z' } : j));
        return { ok: true, updated: opts.ids };
      },
    };

    const sbHost = globalThis.document.createElement('div');
    const wbHost = globalThis.document.createElement('div');
    container.append(sbHost, wbHost);
    const sb = BraidBoard.mount(sbHost, adapter);
    const wb = BraidBoard.mountWorkbench(wbHost, adapter);
    await flushMicrotasks();

    // Header dispatch, workspace path & session count
    const dispatchBtn = sbHost.querySelector('[data-action="open-dispatch"]');
    assert.ok(dispatchBtn, 'sidebar exposes open-dispatch button');
    dispatchBtn.click();
    assert.equal(calls.dispatch, 1);
    assert.equal(sbHost.querySelector('.braid-workspace-strip').dataset.workspacePath, CLOUD);
    assert.equal(sbHost.querySelector('.braid-seg-count').dataset.sessionCount, '3');

    // Quick actions per state: cancel running, retry & handoff failed
    sbHost.querySelector('[data-action="card-cancel"]').click();
    sbHost.querySelector('[data-action="card-retry"]').click();
    sbHost.querySelector('[data-action="card-handoff"]').click();
    await flushMicrotasks();
    const handoffChoice = sbHost.querySelector('[data-handoff-agent]');
    assert.ok(handoffChoice, 'failed card opens inline handoff agent choices');
    handoffChoice.click();
    await flushMicrotasks();
    assert.deepEqual(calls.cancel, ['sb-run-1']);
    assert.equal(calls.restart[0].id, 'sb-err-1');
    assert.equal(calls.handoff[0].id, 'sb-err-1');

    // Scroll preservation on expand/collapse
    const scrollEl = sbHost.querySelector('.braid-scroll');
    scrollEl.scrollTop = 64;
    sbHost.querySelector('.braid-task-summary').click();
    assert.equal(scrollEl.scrollTop, 64);

    // Cross-window archive sync: archive doneJob in workbench -> removed in sidebar immediately
    wbHost.querySelector('[data-wb-nav="completed"]').click();
    await flushMicrotasks();
    wbHost.querySelector('.braid-wb-card[data-job-id="sb-done-1"]').click();
    await flushMicrotasks();
    wbHost.querySelector('[data-action="archive-job"]').click();
    await flushMicrotasks();
    assert.equal(sbHost.querySelector('.braid-seg-count').dataset.sessionCount, '2');

    wb.destroy();
    sb.destroy();
  });
});

test('settings worktrees load lazily and confirm risky cleanup inline', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const calls = { list: 0, cleanup: [] };
    let worktrees = [
      {
        name: 'clean-wt',
        path: '/repo/alpha/.braid/worktrees/clean-wt',
        branch: 'braid/clean-wt',
        repo_root: '/repo/alpha',
        trajectory_id: 'traj-alpha',
        exists: true,
        dirty: false,
        dirty_count: 0,
        job_count: 2,
        running_count: 0,
        merge_diff_cmd: 'git diff HEAD...braid/clean-wt',
        merge_cmd: 'git merge --no-ff braid/clean-wt',
      },
      {
        name: 'dirty-wt',
        path: '/repo/beta/.braid/worktrees/dirty-wt',
        branch: 'braid/dirty-wt',
        repo_root: '/repo/beta',
        trajectory_id: 'traj-beta',
        exists: true,
        dirty: true,
        dirty_count: 3,
        job_count: 1,
        running_count: 0,
      },
      {
        name: 'running-wt',
        path: '/repo/alpha/.braid/worktrees/running-wt',
        branch: 'braid/running-wt',
        repo_root: '/repo/alpha',
        trajectory_id: 'traj-alpha',
        exists: true,
        dirty: false,
        dirty_count: 0,
        job_count: 4,
        running_count: 1,
        running_job_ids: ['live-1'],
      },
      {
        name: 'missing-wt',
        path: '/repo/alpha/.braid/worktrees/missing-wt',
        branch: 'braid/missing-wt',
        repo_root: '/repo/alpha',
        trajectory_id: null,
        exists: false,
        dirty: false,
        dirty_count: 0,
        job_count: 0,
        running_count: 0,
      },
    ];
    const adapter = {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: CLOUD, sessionId: 'sess-cloud' }),
      getSettings: async () => ({ ok: true, config: { ui: {} }, enabled_agents: {} }),
      listModels: async () => ({ ok: true, targets: {}, defaults: {} }),
      listTrajectories: async () => ({ ok: true, trajectories: [] }),
      listWorktrees: async () => {
        calls.list += 1;
        return { ok: true, worktrees };
      },
      cleanupWorktree: async (opts) => {
        calls.cleanup.push(opts);
        if (opts.name === 'running-wt') return { ok: false, active_jobs: ['live-1'] };
        if (opts.name === 'dirty-wt' && !opts.force) {
          return { ok: false, dirty: true, dirty_count: 3 };
        }
        if (opts.name === 'clean-wt') {
          worktrees = worktrees.filter((item) => item.name !== 'clean-wt');
        }
        return { ok: true };
      },
    };

    const settings = BraidBoard.mountSettings(container, adapter);
    await flushMicrotasks();
    assert.equal(calls.list, 0, 'agents tab must not fetch worktrees');
    assert.equal(container.querySelector('[data-settings-worktrees]'), null);

    container.querySelector('[data-settings-tab="sessions"]').click();
    await flushMicrotasks();
    assert.equal(calls.list, 1, 'opening sessions fetches the worktree inventory');
    const card = container.querySelector('[data-settings-worktrees]');
    assert.ok(card, 'managed worktrees card renders');
    assert.equal(container.querySelectorAll('[data-worktree-name]').length, 4);

    const clean = container.querySelector('[data-worktree-name="clean-wt"]');
    assert.match(collectText(clean), /braid\/clean-wt/u);
    assert.match(collectText(clean), /alpha/u, 'multi-repo inventory shows the project short name');
    assert.equal(clean.querySelector('[data-worktree-status="clean"]').textContent, '干净');
    assert.equal(clean.querySelector('.braid-set-wt-path').title.length > 0, true);

    const missing = container.querySelector('[data-worktree-name="missing-wt"]');
    assert.equal(missing.querySelector('[data-worktree-status="missing"]').textContent, '目录缺失');
    const running = container.querySelector('[data-worktree-name="running-wt"]');
    assert.equal(
      running.querySelector('[data-worktree-status="running"]').textContent,
      '运行中任务 (1)'
    );
    const runningBtn = running.querySelector('[data-worktree-cleanup]');
    assert.equal(runningBtn.disabled, true);
    assert.equal(runningBtn.dataset.cleanupBlocked, 'running');
    runningBtn.click();
    await flushMicrotasks();
    assert.equal(calls.cleanup.length, 0, 'disabled running cleanup never reaches the adapter');

    clean.querySelector('[data-worktree-copy="diff"]').click();
    await flushMicrotasks();
    assert.ok(doc.copied.includes('git diff HEAD...braid/clean-wt'));
    clean.querySelector('[data-worktree-cleanup]').click();
    await flushMicrotasks();
    assert.deepEqual(calls.cleanup[0], {
      name: 'clean-wt',
      path: '/repo/alpha/.braid/worktrees/clean-wt',
      trajectoryId: 'traj-alpha',
      force: false,
    });
    assert.equal(container.querySelector('[data-worktree-name="clean-wt"]'), null);

    const dirty = container.querySelector('[data-worktree-name="dirty-wt"]');
    dirty.querySelector('[data-worktree-cleanup]').click();
    await flushMicrotasks();
    assert.equal(calls.cleanup.at(-1).force, false);
    const strip = container.querySelector('[data-worktree-force-confirm="dirty-wt"]');
    assert.ok(strip, 'dirty cleanup reveals the inline force confirmation');
    assert.match(collectText(strip), /3 处未提交改动/u);
    container.querySelector('[data-worktree-force-confirm-btn="dirty-wt"]').click();
    await flushMicrotasks();
    assert.equal(calls.cleanup.at(-1).force, true);
    assert.equal(container.querySelector('[data-worktree-force-confirm="dirty-wt"]'), null);
    settings.destroy();
  });
});

test('session-notes.json persists locally, clamps, clears and busts the board etag', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const trajDir = workspaceTrajectoryDir(repo);
    fs.mkdirSync(trajDir, { recursive: true });
    const file = path.join(trajDir, 'session-notes.json');
    assert.equal(saveSessionNote(trajDir, 'agy:sess-note-1', 'Line one\nLine two\t!').ok, true);
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      'agy:sess-note-1': 'Line one Line two !',
    });
    assert.deepEqual(readSessionNotes(trajDir), { 'agy:sess-note-1': 'Line one Line two !' });
    const savedLong = saveSessionNote(trajDir, 'agy:sess-note-1', '\u754c'.repeat(100));
    assert.equal(savedLong.ok, true);
    assert.equal(Array.from(savedLong.note).length, 80);
    for (const bad of ['', 'x'.repeat(257), 'a\0b']) {
      assert.equal(saveSessionNote(trajDir, bad, 'x').ok, false);
    }
    assert.equal(normalizeSessionNote(null), '');
    assert.equal(saveSessionNote(trajDir, 'agy:sess-note-1', null).ok, true);
    assert.equal('agy:sess-note-1' in readSessionNotes(trajDir), false);

    const jobs = [
      {
        id: 'j1',
        target: 'codex',
        status: 'done',
        caller_host: 'agy',
        caller_session_id: 's1',
        caller_session_title: 'Host Title',
        started_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    const withNote = buildSessionTree(jobs, {
      sessionNotes: { 'agy:s1': 'Local Note' },
    });
    const noteNode = withNote.sessions.find((s) => s.key === 'agy:s1');
    assert.equal(noteNode.title, 'Local Note');
    assert.equal(noteNode.note, 'Local Note');
    assert.equal(noteNode.original_title, 'Host Title');
    assert.equal(noteNode.title_source, 'note');
    const hostOnly = buildSessionTree(jobs, {});
    const hostNode = hostOnly.sessions.find((s) => s.key === 'agy:s1');
    assert.equal(hostNode.title, 'Host Title');
    assert.equal(hostNode.note, null);
    assert.equal(hostNode.original_title, 'Host Title');
    const cliNote = buildSessionTree(
      [{ id: 'c1', target: 'codex', status: 'done', caller_host: 'cli' }],
      { sessionNotes: { __cli__: 'CLI note' } }
    );
    assert.equal(cliNote.sessions.find((s) => s.key === '__cli__').title, 'CLI note');

    updateState((st) => {
      st.jobs.push({
        id: 'note-job-1',
        target: 'codex',
        status: 'done',
        cwd: repo,
        caller_host: 'agy',
        caller_session_id: 'sess-note-1',
        caller_session_title: 'Host Title',
        started_at: new Date(Date.now() - 60_000).toISOString(),
      });
    }, repo);
    const before = listWorkspaceBoard(repo);
    const beforeNode = before.session_tree.sessions.find((s) => s.key === 'agy:sess-note-1');
    assert.equal(beforeNode.title, 'Host Title');
    assert.equal(beforeNode.note, null);
    saveSessionNote(workspaceTrajectoryDir(repo), 'agy:sess-note-1', 'Local title');
    const after = listWorkspaceBoard(repo);
    const afterNode = after.session_tree.sessions.find((s) => s.key === 'agy:sess-note-1');
    assert.equal(afterNode.title, 'Local title');
    assert.equal(afterNode.note, 'Local title');
    assert.equal(afterNode.original_title, 'Host Title');
    assert.equal(after.session_notes['agy:sess-note-1'], 'Local title');
    assert.notEqual(after.etag, before.etag);
    saveSessionNote(workspaceTrajectoryDir(repo), 'agy:sess-note-1', '');
    const cleared = listWorkspaceBoard(repo);
    assert.equal(
      cleared.session_tree.sessions.find((s) => s.key === 'agy:sess-note-1').title,
      'Host Title'
    );
    assert.notEqual(cleared.etag, after.etag);
  });
});

test('concurrent session-note writers keep every key (trajectory lock)', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const trajDir = workspaceTrajectoryDir(repo);
    const moduleUrl = pathToFileURL(path.join(ROOT_DIR, 'src', 'session-tree.mjs')).href;
    const script =
      `import { saveSessionNote } from ${JSON.stringify(moduleUrl)};` +
      'const r = saveSessionNote(process.env.BRAID_NOTE_DIR, process.env.BRAID_NOTE_KEY, ' +
      'process.env.BRAID_NOTE_VALUE); if (!r.ok) process.exit(2);';
    const write = (key, note) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: {
            ...process.env,
            BRAID_NOTE_DIR: trajDir,
            BRAID_NOTE_KEY: key,
            BRAID_NOTE_VALUE: note,
          },
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${code}`))));
      });
    await Promise.all(
      Array.from({ length: 4 }, (_, i) => write(`agy:concurrent-${i}`, `note ${i}`))
    );
    const notes = readSessionNotes(trajDir);
    for (let i = 0; i < 4; i += 1) assert.equal(notes[`agy:concurrent-${i}`], `note ${i}`);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(trajDir, 'session-notes.json'), 'utf8')),
      notes
    );
  });
});

test('workbench inline session-note edits target the owning trajectory and title', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container, doc }) => {
    const { adapter, cloudJob } = createFixture();
    const notes = {
      'traj-cloud': { 'agy:sess-cloud': 'Cloud note' },
      'traj-backend': { 'agy:sess-backend': 'Backend note' },
    };
    const calls = [];
    const handoffCalls = [];
    const baseBoard = adapter.fetchBoard;
    const baseTraj = adapter.fetchTrajectoryJobs;
    adapter.fetchBoard = async () => {
      const board = await baseBoard();
      return { ...board, session_notes: { ...notes['traj-cloud'] } };
    };
    adapter.fetchTrajectoryJobs = async (trajectoryId) => {
      const board = await baseTraj(trajectoryId);
      return { ...board, session_notes: { ...(notes[trajectoryId] || {}) } };
    };
    adapter.setSessionNote = async (payload) => {
      calls.push(payload);
      const traj = payload.trajectoryId || 'traj-cloud';
      const map = notes[traj] || (notes[traj] = {});
      if (payload.note) map[payload.sessionKey] = payload.note;
      else delete map[payload.sessionKey];
      return { ok: true, session_key: payload.sessionKey, note: payload.note };
    };
    adapter.handoffSummary = async (id, opts) => {
      handoffCalls.push({ id, opts });
      return { ok: true, summary: 'COMPACT HANDOFF SUMMARY', bytes: 22, truncated: false };
    };

    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    const cloudGroup = container.querySelector(
      '[data-parent-session="traj-cloud::agy:sess-cloud"]'
    );
    const backendGroup = container.querySelector(
      '[data-parent-session="traj-backend::agy:sess-backend"]'
    );
    assert.ok(cloudGroup);
    assert.ok(backendGroup);
    const cloudTitle = cloudGroup.querySelector('.braid-tree-sess-title');
    assert.equal(collectText(cloudTitle), 'Cloud note');
    assert.match(cloudTitle.title, /Cloud shell/u);
    assert.equal(
      cloudGroup.querySelector('[data-action="edit-session-note"]').dataset.sessionKey,
      'agy:sess-cloud'
    );

    cloudGroup.querySelector('[data-action="edit-session-note"]').click();
    await flushMicrotasks();
    let input = cloudGroup.querySelector('.braid-tree-note-input');
    assert.ok(input);
    assert.equal(input.maxLength, 80);
    assert.equal(input.value, 'Cloud note');
    input.value = 'Updated note';
    input.emit('input', { target: input });
    input.emit('compositionstart', { target: input });
    input.emit('keydown', { key: 'Enter', isComposing: true, target: input });
    await flushMicrotasks();
    assert.equal(calls.length, 0, 'IME composition Enter must not save');
    input.emit('compositionend', { target: input });
    input.emit('keydown', { key: 'Enter', target: input });
    await flushMicrotasks();
    assert.equal(calls.at(-1).sessionKey, 'agy:sess-cloud');
    assert.equal(calls.at(-1).note, 'Updated note');
    assert.equal(calls.at(-1).trajectoryId, 'traj-cloud');
    const refreshedCloud = container.querySelector(
      '[data-parent-session="traj-cloud::agy:sess-cloud"]'
    );
    const updatedTitle = refreshedCloud.querySelector('.braid-tree-sess-title');
    assert.equal(collectText(updatedTitle), 'Updated note');
    assert.match(updatedTitle.title, /Cloud shell/u);

    const backendAfter = container.querySelector(
      '[data-parent-session="traj-backend::agy:sess-backend"]'
    );
    backendAfter.querySelector('[data-action="edit-session-note"]').click();
    await flushMicrotasks();
    input = backendAfter.querySelector('.braid-tree-note-input');
    assert.equal(input.value, 'Backend note');
    input.value = 'Backend updated';
    backendAfter.querySelector('[data-action="save-session-note"]').click();
    await flushMicrotasks();
    assert.equal(calls.at(-1).sessionKey, 'agy:sess-backend');
    assert.equal(calls.at(-1).trajectoryId, 'traj-backend');
    assert.equal(calls.at(-1).note, 'Backend updated');

    let cloudAfter = container.querySelector('[data-parent-session="traj-cloud::agy:sess-cloud"]');
    cloudAfter.querySelector('[data-action="edit-session-note"]').click();
    await flushMicrotasks();
    cloudAfter = container.querySelector('[data-parent-session="traj-cloud::agy:sess-cloud"]');
    cloudAfter.querySelector('[data-action="clear-session-note"]').click();
    for (let i = 0; i < 12; i += 1) await flushMicrotasks();
    assert.equal(calls.at(-1).note, '');
    const finalCloud = Array.from(container.querySelectorAll('[data-parent-session]')).find(
      (node) => String(node.dataset.parentSession || '').startsWith('traj-cloud::')
    );
    assert.equal(collectText(finalCloud.querySelector('.braid-tree-sess-title')), 'Cloud shell');

    const handoffBtn = container.querySelector('[data-action="copy-handoff-summary"]');
    assert.ok(handoffBtn);
    handoffBtn.click();
    await flushMicrotasks();
    assert.equal(handoffCalls.length, 1);
    assert.equal(handoffCalls[0].id, cloudJob.id);
    assert.equal(handoffCalls[0].opts.trajectoryId, 'traj-cloud');
    assert.ok(doc.copied.some((text) => text.includes('COMPACT HANDOFF SUMMARY')));
    assert.ok(collectText(doc.body).includes('已复制精简交接摘要'));
    wb.destroy();
  });
});

test('cross-workspace needs-you rises by latest attention time and badges projects', async () => {
  await withFakeBoardEnv(async ({ BraidBoard, container }) => {
    const { adapter, cloudJob, backendJob } = createFixture();
    cloudJob.status = 'error';
    backendJob.status = 'error';
    cloudJob.finished_at = '2026-12-06T01:10:00Z';
    backendJob.finished_at = '2026-12-06T02:10:00Z';
    const wb = BraidBoard.mountWorkbench(container, adapter);
    await flushMicrotasks();
    container.querySelector('[data-wb-nav="needs_you"]').click();
    await flushMicrotasks();
    const groups = container.querySelectorAll('.braid-tree-ws');
    assert.equal(groups.length, 2);
    assert.equal(
      groups[0].dataset.workspaceGroup,
      'traj-backend',
      'the most recently blocked/failed project rises to the top'
    );
    assert.equal(groups[1].dataset.workspaceGroup, 'traj-cloud');
    for (const card of container.querySelectorAll('.braid-wb-card')) {
      assert.ok(
        card.querySelector('.braid-wb-card-ws'),
        'every cross-workspace card shows a project badge'
      );
    }
    wb.destroy();
  });
});
