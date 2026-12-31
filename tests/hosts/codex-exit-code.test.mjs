// Slice 3A: a Codex command's exit code must survive `aggregated_output`. The native backend
// projects the job event timeline through the MCP `braid_board` detail action.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { boardAction } from '../helpers/native.mjs';
import { updateState, workspaceTrajectoryDir } from '../helpers/state.mjs';
import { rmTree } from '../helpers/windows.mjs';

function commandItem(id, exitCode, aggregatedOutput) {
  return {
    id,
    type: 'command_execution',
    command: `run ${id}`,
    exit_code: exitCode,
    aggregated_output: aggregatedOutput,
  };
}

test('codex exit codes survive aggregated output and settle the row as error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-exit-'));
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const init = spawnSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], {
    cwd: workspace,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(init.status, 0, init.stderr || 'git init failed');

  const prevHome = process.env.BRAID_HOME;
  const prevCfg = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  try {
    const trajectoryDir = workspaceTrajectoryDir(workspace);
    fs.mkdirSync(path.join(trajectoryDir, 'jobs'), { recursive: true });
    const eventsFile = path.join(trajectoryDir, 'jobs', 'codex-exit-1.events.jsonl');
    fs.writeFileSync(
      eventsFile,
      [
        {
          type: 'item.started',
          item: { id: 'ok-out', type: 'command_execution', command: 'true' },
        },
        { type: 'item.completed', item: commandItem('ok-out', 0, 'no output here') },
        {
          type: 'item.started',
          item: { id: 'bad-out', type: 'command_execution', command: 'false' },
        },
        { type: 'item.completed', item: commandItem('bad-out', 3, 'lint failed') },
        {
          type: 'item.started',
          item: { id: 'bad-empty', type: 'command_execution', command: 'x' },
        },
        { type: 'item.completed', item: commandItem('bad-empty', 2, '') },
        { type: 'item.started', item: { id: 'ok-empty', type: 'command_execution', command: 'y' } },
        { type: 'item.completed', item: commandItem('ok-empty', 0, '') },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n') + '\n'
    );
    const now = new Date().toISOString();
    updateState((state) => {
      state.jobs.push({
        id: 'codex-exit-1',
        target: 'codex',
        status: 'done',
        started_at: now,
        finished_at: now,
        cwd: workspace,
        caller_host: 'codex',
        caller_session_id: 'thr-exit',
        root_caller: { host: 'codex', session_id: 'thr-exit' },
        events_file: eventsFile,
      });
    }, workspace);

    const detail = await boardAction(
      {
        surface: 'thread',
        action: 'detail',
        payload: { sessionId: 'thr-exit', workspace, id: 'codex-exit-1' },
      },
      'thr-exit',
      { env: process.env }
    );
    assert.equal(detail.ok, true, JSON.stringify(detail));
    const byId = new Map(
      detail.timeline.items.filter((i) => i.kind === 'tool').map((item) => [item.id, item])
    );

    assert.equal(byId.get('ok-out').output_preview, 'no output here');
    assert.equal(byId.get('ok-out').status, 'done');
    // A non-zero exit must stay visible: the aggregated output alone would swallow it.
    assert.equal(byId.get('bad-out').output_preview, 'lint failed\n[exit 3]');
    assert.equal(byId.get('bad-out').status, 'error');
    assert.equal(byId.get('bad-empty').output_preview, 'exit 2');
    assert.equal(byId.get('bad-empty').status, 'error');
    assert.equal(byId.get('ok-empty').output_preview, 'exit 0');
    assert.equal(byId.get('ok-empty').status, 'done');
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevCfg;
    rmTree(root);
  }
});
