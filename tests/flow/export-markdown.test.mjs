import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRedactedMarkdownExport } from '../../src/export-markdown.mjs';
import { traceFilePath } from '../../src/flow/trace.mjs';
import { detectSensitiveMatches } from '../../src/guardrails.mjs';
import { updateState, workspaceStateDir } from '../../src/job-store.mjs';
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
  const job = {
    id,
    target: 'codex',
    model: 'sol',
    cwd: repo,
    status: 'done',
    started_at: '2026-12-06T00:00:00Z',
    finished_at: '2026-12-06T00:01:00Z',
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
      workspace_delta: [{ path: 'src/fix.mjs' }],
    });
    saveJob(repo, 'turn-2', {
      continued_from: 'turn-1',
      started_at: '2026-12-06T00:02:00Z',
    });
    saveJob(repo, 'turn-3', {
      target: 'agy',
      model: 'neon',
      handed_off_from: 'turn-2',
      started_at: '2026-12-06T00:03:00Z',
    });
    saveJob(repo, 'turn-4', {
      restarted_from: 'turn-3',
      started_at: '2026-12-06T00:04:00Z',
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
      workspace_delta: [{ path: 'src/fix.mjs' }],
    });
    saveJob(repo, 'review-child', {
      parent_job_id: 'fix-child',
      verification: { ok: false, command: 'npm run lint' },
      workspace_delta: [{ path: 'src/fix.mjs' }, { path: 'tests/fix.test.mjs' }],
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
      started_at: '2026-12-06T00:02:00Z',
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
