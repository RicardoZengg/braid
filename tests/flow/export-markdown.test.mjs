import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRedactedMarkdownExport } from '../../src/export-markdown.mjs';
import { traceFilePath } from '../../src/flow/trace.mjs';
import { detectSensitiveMatches } from '../../src/guardrails.mjs';
import {
  extractWorkspaceDeltaPaths,
  normalizeWorkspaceDeltaPath,
  updateState,
  workspaceStateDir,
} from '../../src/job-store.mjs';
import { workspaceTrajectoryDir } from '../../src/config.mjs';
import { gitCommonDir, repoIndexFilePath } from '../../src/repo-family.mjs';
import { withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';

const SECRETS = [
  'ghp_abcdefghijklmnopqrstuvwxyz123456',
  'AKIA1234567890ABCDEF',
  'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
  '-----BEGIN PRIVATE KEY-----\nsynthetic-test-key\n-----END PRIVATE KEY-----',
];

function saveJob(repo, id, overrides = {}) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  const specFile = path.join(dir, `${id}.spec.json`);
  const resultFile = path.join(dir, `${id}.result.md`);
  fs.writeFileSync(specFile, JSON.stringify({ prompt: `Prompt for ${id}\n${SECRETS.join('\n')}` }));
  fs.writeFileSync(resultFile, `Reply for ${id}\n${SECRETS.join('\n')}`);
  const nowMs = Date.now();
  const job = {
    id,
    target: 'codex',
    model: 'sol',
    cwd: repo,
    status: 'done',
    started_at: new Date(nowMs - 300_000).toISOString(),
    finished_at: new Date(nowMs - 240_000).toISOString(),
    spec_file: specFile,
    result_file: resultFile,
    ...overrides,
  };
  updateState((state) => state.jobs.push(job), repo);
  return job;
}

function assertRedacted(exported) {
  assert.equal(exported.ok, true);
  for (const secret of SECRETS) assert.ok(!exported.markdown.includes(secret));
  assert.ok(!exported.markdown.includes('abcdefghijklmnopqrstuvwxyz123456'));
  assert.equal(detectSensitiveMatches(exported.markdown).count, 0);
  assert.ok(exported.redacted_matches >= 8);
  assert.equal(exported.redacted_count, exported.redacted_matches);
}

test('thread export redacts all turns and shows continue, handoff and restart edges', async () => {
  await withTempWorkspace(({ repo }) => {
    saveJob(repo, 'turn-1', {
      branch: `fix/${SECRETS[0]}`,
      worktree_path: path.join(repo, 'worktree'),
      verification: { ok: true, command: 'npm test' },
      workspace_delta: ['M  src/fix.mjs'],
    });
    saveJob(repo, 'turn-2', {
      continued_from: 'turn-1',
      started_at: new Date(Date.now() - 180_000).toISOString(),
    });
    saveJob(repo, 'turn-3', {
      target: 'agy',
      model: 'neon',
      handed_off_from: 'turn-2',
      started_at: new Date(Date.now() - 120_000).toISOString(),
    });
    saveJob(repo, 'turn-4', {
      restarted_from: 'turn-3',
      started_at: new Date(Date.now() - 60_000).toISOString(),
      verification: { ok: false, command: `check ${SECRETS[2]}` },
    });
    const exported = buildRedactedMarkdownExport(repo, 'turn-4');
    assertRedacted(exported);
    assert.equal(exported.kind, 'thread');
    assert.equal(exported.turn_count, 4);
    assert.equal(exported.job_id, 'turn-4');
    assert.equal(exported.filename, 'braid-debrief-turn-4.md');
    assert.match(exported.markdown, /```mermaid\nflowchart LR/u);
    for (const edge of ['continue', 'handoff', 'restart']) {
      assert.ok(exported.markdown.includes(`-->|${edge}|`));
    }
    for (let turn = 1; turn <= 4; turn += 1) {
      assert.ok(exported.markdown.includes(`## Turn ${turn}: turn-${turn}`));
      assert.ok(exported.markdown.includes(`Prompt for turn-${turn}`));
      assert.ok(exported.markdown.includes(`Reply for turn-${turn}`));
    }
    assert.match(exported.markdown, /--verify \*\*PASS\*\* — npm test/u);
    assert.match(exported.markdown, /--verify \*\*FAIL\*\*/u);
    assert.match(exported.markdown, /src\/fix\.mjs/u);
    assert.match(exported.markdown, /Duration: 1m 00s/u);
    const single = buildRedactedMarkdownExport(repo, 'turn-2', { includeThread: false });
    assertRedacted(single);
    assert.equal(single.turn_count, 1);
    assert.doesNotMatch(single.markdown, /```mermaid|Reply for turn-1/u);
  });
});

test('flow export includes trace, timing, verification and deduplicated files', async () => {
  await withTempWorkspace(({ repo }) => {
    const flow = saveJob(repo, 'flow-export', {
      target: 'flow',
      model: 'bugfix-tdd',
      workflow: {
        stages: [
          { key: 'fix', title: 'Fix', phase: 'done' },
          { key: 'review', title: 'Review', phase: 'waiting_approval' },
        ],
      },
    });
    saveJob(repo, 'fix-child', {
      flow_id: flow.id,
      verification: { ok: true, command: `npm test ${SECRETS[0]}` },
      workspace_delta: ['M  src/fix.mjs'],
    });
    saveJob(repo, 'review-child', {
      parent_job_id: 'fix-child',
      verification: { ok: false, command: 'npm run lint' },
      workspace_delta: ['M  src/fix.mjs', 'A  tests/fix.test.mjs'],
    });
    fs.writeFileSync(
      traceFilePath(flow.id, repo),
      JSON.stringify({
        flowId: flow.id,
        flowName: `bugfix ${SECRETS[1]}`,
        startedAt: flow.started_at,
        finishedAt: flow.finished_at,
        steps: [
          {
            stage: 'fix',
            role: 'implement',
            target: 'codex',
            model: 'sol',
            status: 'done',
            summary: SECRETS.join(' '),
            startedAt: flow.started_at,
            finishedAt: flow.finished_at,
          },
        ],
      })
    );
    const exported = buildRedactedMarkdownExport(repo, flow.id);
    assertRedacted(exported);
    assert.equal(exported.kind, 'flow');
    assert.equal(exported.turn_count, 1);
    assert.match(exported.markdown, /```mermaid\nflowchart LR/u);
    assert.match(exported.markdown, /\| # \| Stage \| Model \| Duration \| Share \| Outcome \|/u);
    assert.match(exported.markdown, /- \[x\] Fix \(fix\): done/u);
    assert.match(exported.markdown, /- \[ \] Review \(review\): waiting_approval/u);
    assert.match(exported.markdown, /fix-child: --verify \*\*PASS\*\*/u);
    assert.match(exported.markdown, /review-child: --verify \*\*FAIL\*\*/u);
    assert.equal(exported.markdown.split('- src/fix.mjs').length - 1, 1);
    assert.match(exported.markdown, /Reply for flow-export/u);
  });
});

test('export handles missing jobs, missing trace files, and missing result artifacts', async () => {
  await withTempWorkspace(({ repo }) => {
    assert.deepEqual(buildRedactedMarkdownExport(repo, 'unknown'), {
      ok: false,
      error: 'Job "unknown" not found.',
    });
    const flow = saveJob(repo, 'flow-no-trace', { target: 'flow' });
    fs.unlinkSync(flow.result_file);
    fs.writeFileSync(flow.spec_file, '{truncated-json');
    const exported = buildRedactedMarkdownExport(repo, flow.id);
    assert.equal(exported.ok, true);
    assert.doesNotMatch(exported.markdown, /```mermaid/u);
    assert.match(exported.markdown, /Result unavailable/u);
  });
});

test('export resolves jobs and thread turns from indexed family trajectories', async () => {
  await withTempWorkspaces(2, ({ repos }) => {
    const [primary, sibling] = repos;
    saveJob(primary, 'family-first');
    saveJob(sibling, 'family-next', {
      continued_from: 'family-first',
      started_at: new Date(Date.now() - 240_000).toISOString(),
    });
    const indexFile = repoIndexFilePath(gitCommonDir(primary));
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        trajectories: [{ workspace_root: sibling, trajectory_dir: workspaceStateDir(sibling) }],
      })
    );
    const exported = buildRedactedMarkdownExport(primary, 'family-next');
    assertRedacted(exported);
    assert.equal(exported.turn_count, 2);
    assert.match(exported.markdown, /Reply for family-first/u);
    assert.match(exported.markdown, /Reply for family-next/u);
  });
});

test('B1 porcelain status lines keep their paths (leading-space unstaged markers included)', () => {
  const cases = [
    [' M src/a.mjs', 'src/a.mjs'],
    [' D src/b.mjs', 'src/b.mjs'],
    ['M  src/c.mjs', 'src/c.mjs'],
    ['MM src/d.mjs', 'src/d.mjs'],
    ['?? src/e.mjs', 'src/e.mjs'],
    ['R  old.mjs -> new.mjs', 'new.mjs'],
    ['A  "quoted path.mjs"', 'quoted path.mjs'],
    ['src/plain.mjs', 'src/plain.mjs'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(normalizeWorkspaceDeltaPath(raw), expected, `raw=${JSON.stringify(raw)}`);
  }
  assert.equal(normalizeWorkspaceDeltaPath('   '), '');
  assert.equal(normalizeWorkspaceDeltaPath('../escape.mjs'), '');
  assert.equal(normalizeWorkspaceDeltaPath('C:/abs/path.mjs'), '');
});

test('B1 extractWorkspaceDeltaPaths falls back to the result .status.json deltas', async () => {
  await withTempWorkspace(({ repo }) => {
    const job = saveJob(repo, 'delta-status', { workspace_delta: [] });
    fs.writeFileSync(
      `${job.result_file}.status.json`,
      JSON.stringify({ workspace_delta: [' M src/a.mjs', '?? src/e.mjs'] })
    );
    assert.deepEqual(extractWorkspaceDeltaPaths(job), ['src/a.mjs', 'src/e.mjs']);
    const withInline = { ...job, workspace_delta: [' D src/b.mjs', { path: 'M  src/c.mjs' }] };
    assert.deepEqual(extractWorkspaceDeltaPaths(withInline), [
      'src/b.mjs',
      'src/c.mjs',
      'src/a.mjs',
      'src/e.mjs',
    ]);
  });
});

test('legacy flow export reads a drifted trajectory trace without dying', async () => {
  await withTempWorkspace(({ repo, home }) => {
    const trajDir = path.join(home, 'trajectories', 'legacy-drifted');
    fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
    const resultFile = path.join(trajDir, 'jobs', 'flow-legacy.result.md');
    fs.writeFileSync(resultFile, 'Legacy flow reply body');
    const startedAt = '2026-12-06T00:00:00.000Z';
    const finishedAt = '2026-12-06T00:01:00.000Z';
    fs.writeFileSync(
      path.join(trajDir, 'jobs', 'flow-legacy.trace.json'),
      JSON.stringify({
        version: 1,
        flowId: 'flow-legacy',
        flowName: 'legacy flow',
        startedAt,
        finishedAt,
        steps: [
          {
            stage: 'fix',
            role: 'implement',
            target: 'codex',
            model: 'sol',
            status: 'done',
            summary: 'Applied the fix',
            startedAt,
            finishedAt,
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(trajDir, 'state.json'),
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          {
            id: 'flow-legacy',
            target: 'flow',
            status: 'done',
            cwd: repo,
            model: 'legacy-flow',
            started_at: startedAt,
            finished_at: finishedAt,
            result_file: resultFile,
          },
        ],
      })
    );
    // The recorded cwd hashes to a different trajectory dir than this moved one.
    assert.notEqual(workspaceTrajectoryDir(repo), trajDir);
    const exported = buildRedactedMarkdownExport(null, 'flow-legacy', { trajectoryDir: trajDir });
    assert.equal(exported.ok, true);
    assert.equal(exported.kind, 'flow');
    assert.match(exported.markdown, /Legacy flow reply body/u);
    assert.match(exported.markdown, /Step-by-step timing breakdown/u);
  });
});

test('B9 legacy trajectory export tolerates a null workspace and a cwd-less job', async () => {
  await withTempWorkspace(({ home }) => {
    const trajDir = path.join(home, 'trajectories', 'legacy-null-workspace');
    fs.mkdirSync(path.join(trajDir, 'jobs'), { recursive: true });
    const resultFile = path.join(trajDir, 'jobs', 'j1.result.md');
    fs.writeFileSync(resultFile, 'Legacy reply body');
    fs.writeFileSync(
      path.join(trajDir, 'state.json'),
      JSON.stringify({
        workspace_root: null,
        jobs: [{ id: 'j1', target: 'codex', status: 'done', result_file: resultFile }],
      })
    );
    const exported = buildRedactedMarkdownExport(null, 'j1', { trajectoryDir: trajDir });
    assert.equal(exported.ok, true);
    assert.match(exported.markdown, /Delegation debrief: j1/u);
    assert.match(exported.markdown, /Legacy reply body/u);
    // The daemon cwd must never be adopted as the legacy trajectory's workspace.
    assert.equal(fs.existsSync(workspaceTrajectoryDir(process.cwd())), false);
  });
});

test('BUG-13 export never leaks the absolute repo or worktree path', async () => {
  await withTempWorkspace(({ repo }) => {
    const wt = path.join(repo, 'wt-checkout');
    saveJob(repo, 'abs-1', { worktree_path: wt, branch: 'braid/abs-1' });
    const exported = buildRedactedMarkdownExport(repo, 'abs-1');
    assert.equal(exported.ok, true);
    assert.ok(!exported.markdown.includes(repo), 'absolute repo path leaked');
    assert.ok(!exported.markdown.includes(wt), 'absolute worktree path leaked');
    assert.match(exported.markdown, /- Worktree: wt-checkout/u);
  });
});

test('export strips machine workspace-delta and verification footers from Reply', async () => {
  await withTempWorkspace(({ repo }) => {
    const job = saveJob(repo, 'footer-1', { workspace_delta: [' M src/app.mjs'] });
    fs.writeFileSync(
      job.result_file,
      'Summary ready.\n\n---\n[braid workspace delta]\n- M src/app.mjs\n' +
        '\n---\n[braid verification: PASS in 0.4s] `npm test`\n'
    );
    const exported = buildRedactedMarkdownExport(repo, job.id);
    assert.equal(exported.ok, true);
    assert.match(exported.markdown, /### Reply\nSummary ready\./u);
    assert.doesNotMatch(exported.markdown, /\[braid workspace delta\]/u);
    assert.doesNotMatch(exported.markdown, /\[braid verification:/u);
  });
});
