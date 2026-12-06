import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { loadState } from '../../src/job-store.mjs';

test('BUG-20 read-only state access does not create a trajectory directory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-readonly-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-readonly-repo-'));
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  try {
    assert.deepEqual(loadState(repo), { jobs: [], sessions: {} });
    assert.equal(fs.existsSync(workspaceTrajectoryDir(repo)), false);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
