import test from 'node:test';
import assert from 'node:assert/strict';
import { collectText, flushMicrotasks, withFakeBoardEnv } from '../helpers/fake-dom.mjs';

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
