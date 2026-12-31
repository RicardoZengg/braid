import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { buildRedactedMarkdownExport } from '../../src/export-markdown.mjs';
import { buildCompactHandoffSummary } from '../../src/handoff.mjs';
import {
  diagnosticPacket,
  readObservation,
  readTerminalObservation,
} from '../../src/job-diagnostics.mjs';
import { readJobWorkspaceDiff } from '../../src/job-diff.mjs';
import { getNativeCoreStatus, resetNativeCoreForTest } from '../../src/native-core.mjs';
import { evaluateRoute } from '../../src/routing.mjs';
import { listWorkspaceBoard, readBoardJobDetail } from '../../src/sidebar-state.mjs';
import { collectUsageLedger } from '../../src/usage-ledger.mjs';
import { FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

const binding =
  process.env.BRAID_RUST_NODE_PATH || path.join(ROOT_DIR, 'rust/target/release/braid_node.node');
const skip =
  !fs.existsSync(binding) &&
  process.env.BRAID_CORE_BACKEND !== 'rust' &&
  process.env.BRAID_REQUIRE_RUST_NODE !== '1';

function nativeTest(name, run) {
  test(name, { skip }, async (t) =>
    withTempWorkspace(async ({ repo, home }) => {
      const env = process.env;
      process.env = { ...env, BRAID_CONFIG_DIR: home, BRAID_CORE_BACKEND: 'rust' };
      delete process.env.BRAID_CONFIG;
      delete process.env.BRAID_ROUTING_DEPTH;
      for (const [target, file] of Object.entries(FAKE_FILES)) {
        process.env[`${target.toUpperCase()}_BIN`] = file;
      }
      try {
        const addon = createRequire(import.meta.url)(path.resolve(binding));
        // Spy on the real binding: a timeline or result probe alone must not satisfy a board read.
        const wire = t.mock.method(addon, 'invokeReadonlyQueryJson');
        const hit = (operation) => {
          assert.equal(getNativeCoreStatus().backend, 'rust', operation);
          const calls = wire.mock.calls.map((call) => JSON.parse(call.arguments[0]).operation);
          assert.ok(calls.includes(operation), `${operation} missing from ${calls}`);
          wire.mock.resetCalls();
          resetNativeCoreForTest();
        };
        const dir = workspaceTrajectoryDir(repo);
        fs.mkdirSync(dir, { recursive: true });
        const job = {
          id: 'turn-1',
          target: 'codex',
          status: 'done',
          cwd: repo,
          started_at: new Date().toISOString(),
          prompt: 'Check the change',
          result_file: path.join(dir, 'reply'),
          usage: { input_tokens: 40, output_tokens: 2 },
        };
        fs.writeFileSync(job.result_file, 'Reviewed.');
        const save = (jobs) =>
          fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ jobs }));
        save([job]);
        resetNativeCoreForTest();
        await run({ t, repo, dir, job, hit, save });
      } finally {
        resetNativeCoreForTest();
        process.env = env;
      }
    })
  );
}

nativeTest('workspace usage accounts for the resolved family, not job cwd', ({ repo, hit }) => {
  const ledger = collectUsageLedger({ workspace: repo });
  assert.equal(ledger.by_target.codex.total_tokens, 42);
  hit('query.usage');
});

nativeTest(
  'delivery reads keep turn attribution and render bounded, current evidence',
  ({ repo, job, hit }) => {
    const diff = readJobWorkspaceDiff(repo, job.id, { mode: 'turn' });
    assert.equal(diff.unavailable_reason, 'missing_commit_range');
    hit('query.diff');
    const exported = buildRedactedMarkdownExport(repo, job.id);
    assert.match(exported.markdown, /### Reply\nReviewed\./u);
    hit('query.export');
    const handoff = buildCompactHandoffSummary({ job, root: repo, maxBytes: 512 });
    assert.match(handoff.summary, /Conclusion: Reviewed\./u);
    assert.ok(handoff.bytes <= 512);
    hit('query.handoff');
  }
);

nativeTest(
  'observe retains live worker evidence within the UTF-8 budget including LF',
  ({ job, dir, hit }) => {
    const progress_file = path.join(dir, 'progress.json');
    fs.writeFileSync(progress_file, JSON.stringify({ latest_text: '验证🌍'.repeat(8000) }));
    const running = { ...job, status: 'running', pid: process.pid, progress_file };
    const view = { status: 'running', worker_check: { state: 'matched' } };
    const live = readObservation(running, view);
    assert.equal(live.worker_check.state, 'matched');
    assert.equal(live.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(live) + '\n') <= 8192);
    hit('query.observe');
    assert.equal(readTerminalObservation(job, 'done').result_available, true);
    hit('query.observe');
    assert.equal(diagnosticPacket(job).status, 'done');
    hit('query.status');
  }
);

nativeTest('board and detail keep scoped IDs and terminal refresh', ({ job, repo, hit }) => {
  const board = listWorkspaceBoard(repo, { ifNoneMatch: null });
  assert.equal(board.jobs[0].id, job.id);
  hit('query.board');
  const detail = readBoardJobDetail(repo, job.id, { trajectoryId: board.trajectory_id });
  assert.equal(detail.result_text, 'Reviewed.');
  hit('query.detail');
  assert.equal(
    readBoardJobDetail(repo, job.id, { timelineOnly: true }).full_refresh_required,
    true
  );
  hit('query.detail');
  assert.equal(listWorkspaceBoard(repo, { ifNoneMatch: board.etag }).not_modified, true);
});

nativeTest('route preview respects disabled routing', ({ repo, hit }) => {
  const route = evaluateRoute({ cwd: repo }, { config: { routing: { mode: 'off' } } });
  assert.equal(route.decision, 'keep_local');
  hit('policy.route');
});
