import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  inspectTrajectorySummaryMeta,
  readTrajectoryStateStrict,
} from '../../src/trajectory-manage.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

test('BUG-21 can_delete mirrors the default delete call; extras need confirm', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const dir = (id) => path.join(home, 'trajectories', id);

    write(path.join(dir('plain'), 'state.json'), { workspace_root: repo, jobs: [] });
    const plain = inspectTrajectorySummaryMeta(
      dir('plain'),
      readTrajectoryStateStrict(dir('plain'))
    );
    assert.equal(plain.can_delete, true);
    assert.equal(plain.can_delete_with_extras, true);

    write(path.join(dir('configured'), 'state.json'), { workspace_root: repo, jobs: [] });
    write(path.join(dir('configured'), 'config.json'), {});
    const configuredDir = dir('configured');
    const configured = inspectTrajectorySummaryMeta(
      configuredDir,
      readTrajectoryStateStrict(configuredDir)
    );
    assert.equal(configured.can_delete, false);
    assert.equal(configured.delete_block_reason, 'has_config');
    assert.equal(configured.can_delete_with_extras, true);

    write(path.join(dir('used'), 'state.json'), {
      workspace_root: repo,
      jobs: [{ id: 'job-1', status: 'done', cwd: repo }],
    });
    const usedDir = dir('used');
    const used = inspectTrajectorySummaryMeta(usedDir, readTrajectoryStateStrict(usedDir));
    assert.equal(used.can_delete, false);
    assert.equal(used.delete_block_reason, 'not_empty');
    assert.equal(used.can_delete_with_extras, false);
  });
});
