import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStagedGraphSnapshot,
  renderDagMermaid,
  renderDagText,
  renderTraceFooter,
  renderTraceMarkdown,
} from '../../src/flow/trace-render.mjs';
import { traceFilePath } from '../../src/flow/trace.mjs';
import { loadState, updateState } from '../helpers/state.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';

const braidInHome = (args, options = {}) =>
  runBraidInHome(args, { ...options, env: { BRAID_BIN, ...options.env } });

const task = (key, target = 'codex', extra = {}) => ({
  key,
  target,
  prompt: `do ${key}`,
  ...extra,
});

function writeStaged(repo, name, workflow) {
  const file = path.join(repo, '.braid', 'flows', `${name}.mjs`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `export const workflow = ${JSON.stringify(workflow, null, 2)};\n`);
  return file;
}

const validWorkflow = {
  stages: [
    { key: 'plan', tasks: [task('draft')] },
    {
      key: 'build',
      dependsOn: ['plan'],
      tasks: [
        task('code', 'codex', { retry: { maxRounds: 2 }, timeout: '2m', verify: 'npm test' }),
      ],
    },
    { key: 'review', dependsOn: ['build'], tasks: [task('audit')] },
    {
      key: 'ship',
      dependsOn: ['review'],
      onFail: { goto: 'repair' },
      tasks: [task('deploy')],
    },
    { key: 'repair', tasks: [task('fix')] },
  ],
};

test('braid flow validate passes a staged DAG + retry flow and writes zero jobs', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    writeStaged(repo, 'dagflow', validWorkflow);
    const before = loadState(repo).jobs.length;

    const json = braidInHome(['flow', 'validate', 'dagflow', '--json'], { cwd: repo, home });
    assert.equal(json.code, 0, json.stderr);
    const data = JSON.parse(json.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.kind, 'staged');
    assert.match(data.definition_hash, /^[0-9a-f]{16}$/u);
    assert.equal(data.stage_count, 5);
    assert.equal(data.task_count, 5);
    assert.equal(data.stages.length, 5);
    assert.ok(data.targets.every((t) => t.enabled && t.binary_found));
    assert.match(data.mermaid, /```mermaid\nflowchart TD/u);
    assert.match(data.mermaid, /st_0 --> st_1/u);
    assert.match(data.mermaid, /onFail/u);
    assert.match(data.mermaid, /retry \(<=2\)/u);

    const text = braidInHome(['flow', 'validate', 'dagflow'], { cwd: repo, home });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Flow dagflow \(staged\): VALID/u);
    assert.match(text.stdout, /Definition hash:/u);
    assert.match(text.stdout, /plan/u);

    assert.equal(loadState(repo).jobs.length, before, 'validate must not write jobs');
  });
});

test('braid flow validate rejects invalid workflows with structured error codes', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const cases = [
      {
        name: 'fwd',
        code: 'invalid_stage:depends_on',
        workflow: {
          stages: [
            { key: 'a', dependsOn: ['b'], tasks: [task('t')] },
            { key: 'b', tasks: [task('t')] },
          ],
        },
      },
      {
        name: 'back',
        code: 'invalid_stage:on_fail',
        workflow: {
          stages: [
            { key: 'a', tasks: [task('t')] },
            { key: 'b', onFail: { goto: 'a' }, tasks: [task('t')] },
          ],
        },
      },
      {
        name: 'noretrytimeout',
        code: 'invalid_stage:retry_timeout',
        workflow: {
          stages: [
            { key: 'a', tasks: [task('t', 'codex', { retry: { maxRounds: 2 }, verify: 'x' })] },
          ],
        },
      },
      {
        name: 'traversal',
        code: 'invalid_stage_path',
        workflow: {
          stages: [{ key: 'a', tasks: [task('t', 'codex', { output: '../outside.json' })] }],
        },
      },
    ];
    for (const c of cases) {
      writeStaged(repo, c.name, c.workflow);
      const res = braidInHome(['flow', 'validate', c.name, '--json'], { cwd: repo, home });
      assert.notEqual(res.code, 0, `${c.name} should fail`);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, false, c.name);
      assert.ok(
        data.errors.some((e) => e.code === c.code),
        `${c.name}: expected ${c.code} in ${JSON.stringify(data.errors)}`
      );
    }

    writeStaged(repo, 'disabled', { stages: [{ key: 'a', tasks: [task('t', 'codex')] }] });
    const cfgFile = path.join(repo, '.braid', 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ agents: { codex: { enabled: false } } }));
    try {
      const res = braidInHome(['flow', 'validate', 'disabled', '--json'], { cwd: repo, home });
      assert.notEqual(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.ok(data.errors.some((e) => e.code === 'target_disabled' && e.target === 'codex'));
    } finally {
      fs.unlinkSync(cfgFile);
    }
  });
});

test('braid flow validate imports a functional flow without invoking its runner', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const sentinel = path.join(repo, 'runner-invoked.txt');
    const file = path.join(repo, '.braid', 'flows', 'func.mjs');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        "import fs from 'node:fs';",
        `const sentinel = ${JSON.stringify(sentinel)};`,
        'export default async () => {',
        "  fs.writeFileSync(sentinel, 'invoked');",
        "  return 'ok';",
        '};',
      ].join('\n')
    );
    const res = braidInHome(['flow', 'validate', 'func', '--json'], { cwd: repo, home });
    assert.equal(res.code, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.kind, 'functional');
    assert.match(data.note, /zero agents were dispatched/u);
    assert.equal(fs.existsSync(sentinel), false, 'runner must never be invoked');
  });
});

const dagWorkflow = {
  stages: [
    { key: 'alpha', tasks: [task('a1')] },
    {
      key: 'beta',
      dependsOn: ['alpha'],
      when: { stage: 'alpha', status: 'failed' },
      tasks: [task('b1')],
    },
    {
      key: 'gamma',
      dependsOn: ['alpha'],
      onFail: { goto: 'omega' },
      tasks: [task('g1', 'codex', { retry: { maxRounds: 3 }, timeout: '2m', verify: 'x' })],
    },
    { key: 'delta', dependsOn: ['beta', 'gamma'], tasks: [task('d1')] },
    { key: 'omega', dependsOn: ['delta'], tasks: [task('o1')] },
  ],
};

const dagSnapshot = {
  version: 1,
  definition_hash: 'deadbeefdeadbeef',
  phase: 'failed',
  waiting_stage: null,
  execution_seq: 1,
  stages: [
    { key: 'alpha', title: 'alpha', phase: 'done' },
    { key: 'beta', title: 'beta', phase: 'skipped', skipped_reason: 'when_unmet' },
    {
      key: 'gamma',
      title: 'gamma',
      phase: 'failed',
      fallback_target: 'omega',
      fallback_routed: true,
    },
    { key: 'delta', title: 'delta', phase: 'pending' },
    { key: 'omega', title: 'omega', phase: 'done' },
  ],
  tasks: {
    'alpha/a1': { phase: 'done' },
    'gamma/g1': { phase: 'failed', round: 3, attempts: [{ job_id: 'j1' }, { job_id: 'j2' }] },
    'omega/o1': { phase: 'done' },
  },
  recovered_via_fallback: [{ from: 'gamma', to: 'omega', error: 'boom' }],
};

test('DAG mermaid and text render branches, skips, onFail fallback and retry rounds', () => {
  const graph = buildStagedGraphSnapshot(dagWorkflow, dagSnapshot);
  const groups = [{ name: 'gamma', models: ['gpt-6'], durationMs: 120_000 }];

  const mermaid = renderDagMermaid(graph, groups);
  assert.match(mermaid, /```mermaid\nflowchart TD/u);
  for (const key of ['alpha', 'beta', 'gamma', 'delta', 'omega']) {
    assert.match(mermaid, new RegExp(`${key}`, 'u'));
  }
  assert.match(mermaid, /SKIPPED/u);
  assert.match(mermaid, /onFail \(taken\)/u);
  assert.match(mermaid, /retry \(3 rounds\)/u);
  assert.match(mermaid, /st_0 --> st_2/u);
  assert.match(mermaid, /"gamma · FAILED<br\/>gpt-6 · 2m 00s<br\/>3 rounds"/u);

  const text = renderDagText(graph, groups);
  assert.match(text, /✓ alpha/u);
  assert.match(text, /↷ beta/u);
  assert.match(text, /skip: when_unmet/u);
  assert.match(text, /✗ gamma/u);
  assert.match(text, /3 rounds/u);
  assert.match(text, /Fallback recovery: gamma -> omega/u);

  const withSteps = {
    flowName: 'dagflow',
    flowId: 'flow-dag',
    startedAt: dagSnapshot.stages[0].started_at || '2026-12-18T00:00:00.000Z',
    finishedAt: '2026-12-18T00:05:00.000Z',
    steps: [
      {
        stage: 'gamma',
        role: 'g1',
        target: 'codex',
        model: 'gpt-6',
        status: 'error',
        round: 3,
        startedAt: '2026-12-18T00:00:00.000Z',
        finishedAt: '2026-12-18T00:02:00.000Z',
      },
    ],
    graph,
  };
  const md = renderTraceMarkdown(withSteps);
  assert.match(md, /flowchart TD/u);
  assert.match(md, /\(r3\)/u);
  const footer = renderTraceFooter(withSteps);
  assert.match(footer, /Fallback recovery: gamma -> omega/u);

  const graphOnly = renderTraceMarkdown({ flowName: 'dagflow', graph });
  assert.match(graphOnly, /flowchart TD/u);
});

test('braid flow trace renders the staged DAG from job.workflow', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const jobsDir = path.join(repo, '.braid', 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    const specFile = path.join(jobsDir, 'flow-dag.spec.json');
    fs.writeFileSync(specFile, JSON.stringify({ workflow_definition: dagWorkflow }));
    const id = 'flow-dag';
    const now = Date.now();
    const startedAt = new Date(now - 120_000).toISOString();
    const finishedAt = new Date(now).toISOString();
    updateState((state) => {
      state.jobs.push({
        id,
        target: 'flow',
        status: 'done',
        cwd: repo,
        model: 'dagflow',
        started_at: startedAt,
        finished_at: finishedAt,
        spec_file: specFile,
        result_file: path.join(jobsDir, `${id}.result.md`),
        log_file: path.join(jobsDir, `${id}.log`),
        workflow: dagSnapshot,
      });
    }, repo);
    const traceFile = traceFilePath(id, repo);
    fs.mkdirSync(path.dirname(traceFile), { recursive: true });
    fs.writeFileSync(
      traceFile,
      JSON.stringify({
        version: 1,
        flowId: id,
        flowName: 'dagflow',
        startedAt,
        finishedAt,
        steps: [
          {
            stage: 'gamma',
            role: 'g1',
            target: 'codex',
            model: 'gpt-6',
            status: 'error',
            round: 3,
            startedAt,
            finishedAt,
          },
        ],
      })
    );

    const md = braidInHome(['flow', 'trace', id, '--markdown'], { cwd: repo, home });
    assert.equal(md.code, 0, md.stderr);
    assert.match(md.stdout, /flowchart TD/u);
    assert.match(md.stdout, /SKIPPED/u);
    assert.match(md.stdout, /onFail \(taken\)/u);
    assert.match(md.stdout, /retry \(3 rounds\)/u);
    assert.match(md.stdout, /\(r3\)/u);

    const text = braidInHome(['flow', 'trace', id], { cwd: repo, home });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Fallback recovery: gamma -> omega/u);
    assert.match(text.stdout, /skip: when_unmet/u);
    assert.match(text.stdout, /3 rounds/u);
  });
});

test('legacy non-staged traces still render flowchart LR without a graph', () => {
  const legacy = {
    flowName: 'legacy',
    flowId: 'flow-legacy',
    startedAt: '2026-12-18T00:00:00.000Z',
    finishedAt: '2026-12-18T00:01:00.000Z',
    steps: [
      {
        stage: 'dev',
        role: 'coder',
        target: 'agy',
        model: 'gemini-4-neon-high',
        startedAt: '2026-12-18T00:00:00.000Z',
        finishedAt: '2026-12-18T00:01:00.000Z',
      },
    ],
  };
  const md = renderTraceMarkdown(legacy);
  assert.match(md, /flowchart LR/u);
  assert.doesNotMatch(md, /flowchart TD/u);
  const footer = renderTraceFooter(legacy);
  assert.doesNotMatch(footer, /Fallback recovery/u);
  assert.match(footer, /braid flow trace flow-legacy --markdown/u);
});
