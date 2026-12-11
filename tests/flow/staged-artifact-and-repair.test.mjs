import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureWorkflowCheckpoint,
  readStagedOutput,
  readVerifiedStageResult,
  repairArtifact,
  resolvePlaceholders,
  setStagedOutput,
  writeVerifiedStageResult,
} from '../../src/flow/checkpoint.mjs';
import { FlowError, flowExitCode, startFlow } from '../../src/flow/errors.mjs';
import {
  validateStageManifestPaths,
  validateStagedWorkflowDefinition,
} from '../../src/flow/staged.mjs';
import { traceFilePath } from '../../src/flow/trace.mjs';
import { loadState, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { makeTempGitRepo, rmFlowDir, runFlowBraid } from '../helpers/flow.mjs';
import { runBraidInHome } from '../helpers/sidebar.mjs';

const RM = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };
const DEFINITION = {
  stages: [{ key: 'dev', title: 'Dev', tasks: [{ key: 'api', target: 'codex', prompt: 'build' }] }],
};

async function withIsolatedRepo(fn) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-c2-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-c2-home-'));
  const prevHome = process.env.BRAID_HOME;
  const prevConfig = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_HOME = home;
  process.env.BRAID_CONFIG_DIR = home;
  try {
    return await fn(repo);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevConfig === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = prevConfig;
    fs.rmSync(repo, RM);
    fs.rmSync(home, RM);
  }
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function catchErr(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to throw');
}

function saveFlowJob(repo, id) {
  const dir = path.join(workspaceStateDir(repo), 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  const specFile = path.join(dir, `${id}.spec.json`);
  fs.writeFileSync(specFile, '{}');
  updateState(
    (state) =>
      state.jobs.push({
        id,
        target: 'flow',
        status: 'running',
        cwd: repo,
        spec_file: specFile,
      }),
    repo
  );
  return specFile;
}

test('paused artifact re-injected with setStagedOutput is read back and resolved', async () => {
  await withIsolatedRepo((repo) => {
    const stagedOutput = 'flow_1.dev.api';
    const value = { text: 'recovered {{stages.dev.title}}', tags: ['{{tag}}'] };
    const file = setStagedOutput({ workspace: repo, stagedOutput, value });
    assert.ok(fs.existsSync(file));
    assert.deepEqual(readStagedOutput({ workspace: repo, stagedOutput }), value);
    assert.deepEqual(
      resolvePlaceholders(readStagedOutput({ workspace: repo, stagedOutput }), {
        stages: { dev: { title: 'Dev' } },
        tag: 't1',
      }),
      { text: 'recovered Dev', tags: ['t1'] }
    );
    assert.equal(resolvePlaceholders('{{unknown}} stays', {}), '{{unknown}} stays');
    assert.equal(resolvePlaceholders('{{obj}}', { obj: { a: 1 } }), '{"a":1}');
    assert.equal(resolvePlaceholders(7, {}), 7);
    assert.equal(readStagedOutput({ workspace: repo, stagedOutput: 'absent' }), null);

    const traversal = catchErr(() =>
      setStagedOutput({ workspace: repo, stagedOutput: '../escape', value: 1 })
    );
    assert.equal(traversal.code, 'invalid_stage_output:staged_output');
    assert.match(traversal.message, /Invalid staged output name/);

    fs.mkdirSync(path.join(workspaceStateDir(repo), 'staged-output'), { recursive: true });
    fs.writeFileSync(path.join(workspaceStateDir(repo), 'staged-output', 'bad.json'), '{oops');
    assert.equal(
      catchErr(() => readStagedOutput({ workspace: repo, stagedOutput: 'bad' })).code,
      'malformed_stage_output:staged'
    );
  });
});

test('repairArtifact v2 requires base_checksum, rejects a mismatch and re-verifies', async () => {
  await withIsolatedRepo((repo) => {
    const abs = path.join(repo, 'artifacts', 'dev.api.json');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify({ answer: 1 }));
    const checksum = sha256(abs);
    const artifact = 'artifacts/dev.api.json';

    const noBase = catchErr(() => repairArtifact({ workspace: repo, artifact }));
    assert.equal(noBase.code, 'repair_base_checksum_required');
    assert.equal(noBase.evidence.expected, checksum);
    assert.match(noBase.evidence.nextSteps[0], /braid flow repair/u);

    const mismatch = catchErr(() =>
      repairArtifact({ workspace: repo, artifact, baseChecksum: 'deadbeef' })
    );
    assert.equal(mismatch.code, 'artifact_checksum_mismatch');
    assert.equal(mismatch.evidence.expected, 'deadbeef');
    assert.match(mismatch.evidence.why, new RegExp(checksum, 'u'));

    const repaired = repairArtifact({ workspace: repo, artifact, baseChecksum: checksum });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.code, 'repaired');
    assert.equal(repaired.artifact, artifact);
    assert.equal(repaired.checksum, checksum);
    assert.equal(repaired.reverify.ok, true);
    assert.equal(repaired.reverify.checksum, checksum);
    assert.deepEqual(repaired.reverify.value, { answer: 1 });

    const rewritten = repairArtifact({
      workspace: repo,
      artifact,
      baseChecksum: checksum,
      value: { answer: 2 },
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(abs, 'utf8')), { answer: 2 });
    const next = sha256(abs);
    assert.notEqual(next, checksum);
    assert.equal(rewritten.checksum, checksum);
    assert.equal(rewritten.reverify.checksum, next);

    const staged = repairArtifact({
      workspace: repo,
      artifact,
      baseChecksum: next,
      stages: [artifact, 'artifacts/missing.json'],
    });
    assert.equal(staged.code, 'repair_incomplete');
    assert.equal(staged.stages[0].ok, true);
    assert.equal(staged.stages[0].code, 'verified');
    assert.equal(staged.stages[0].checksum, next);
    assert.equal(staged.stages[1].ok, false);
    assert.equal(staged.stages[1].code, 'invalid_stage_output:missing');
    assert.deepEqual(Object.keys(staged.stages[1].error).sort(), [
      'code',
      'expected',
      'nextSteps',
      'why',
    ]);

    assert.equal(
      catchErr(() => repairArtifact({ workspace: repo, artifact: '../outside.json' })).code,
      'invalid_stage_output:artifact'
    );
    assert.equal(
      catchErr(() => repairArtifact({ workspace: repo, artifact: 'artifacts/none.json' })).code,
      'invalid_stage_output:missing'
    );
  });
});

test('invalid stage definitions and artifacts carry stable evidence and exit codes', async () => {
  const badKey = await startFlow(() =>
    validateStagedWorkflowDefinition({ stages: [{ key: 'bad key!', tasks: [] }] })
  );
  assert.equal(badKey.ok, false);
  assert.equal(badKey.exit_code, 2);
  assert.equal(badKey.error.code, 'invalid_stage_key');
  assert.deepEqual(Object.keys(badKey.error).sort(), ['code', 'expected', 'nextSteps', 'why']);

  const unknown = await startFlow(() =>
    validateStagedWorkflowDefinition({
      stages: [
        {
          key: 'a',
          tasks: [{ key: 't', target: 'codex', prompt: 'x', inputs: [{ stageKey: 'later' }] }],
        },
      ],
    })
  );
  assert.equal(unknown.error.code, 'unknown_stage');
  assert.equal(unknown.exit_code, 2);

  await assert.rejects(
    () =>
      startFlow(() => Promise.reject(new FlowError('invalid_stage:x', { why: 'boom' })), {
        want: true,
      }),
    (err) => err instanceof FlowError && err.code === 'invalid_stage:x'
  );
  await assert.rejects(
    () =>
      startFlow(() => {
        throw new Error('plain failure');
      }),
    /plain failure/u
  );

  assert.equal(flowExitCode('staged_flow_conflict'), 2);
  assert.equal(flowExitCode('invalid_stage_key:stage'), 2);
  assert.equal(flowExitCode('unknown_stage:ref'), 2);
  assert.equal(flowExitCode('malformed_stage_output:json'), 2);
  assert.equal(flowExitCode('unknown_flow'), 3);
  assert.equal(flowExitCode('invalid_stage:task'), 2);
  assert.equal(flowExitCode('unknown_flow'), 3);
  assert.equal(flowExitCode('unexpected'), 1);
});

test('repeated checkpoint claim under a drifted definition is a staged_flow_conflict', async () => {
  await withIsolatedRepo(async (repo) => {
    const flowId = 'flow_conflict_1';
    const specFile = saveFlowJob(repo, flowId);
    const def = validateStagedWorkflowDefinition(DEFINITION);
    assert.equal(
      ensureWorkflowCheckpoint(flowId, def, specFile, repo).definition_hash,
      def.definitionHash
    );
    assert.equal(
      ensureWorkflowCheckpoint(flowId, def, specFile, repo).definition_hash,
      def.definitionHash
    );

    const drifted = validateStagedWorkflowDefinition({
      stages: [{ key: 'dev2', tasks: [{ key: 'api', target: 'codex', prompt: 'build' }] }],
    });
    const conflict = await startFlow(() =>
      ensureWorkflowCheckpoint(flowId, drifted, specFile, repo)
    );
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'staged_flow_conflict');
    assert.equal(conflict.exit_code, 2);
    assert.match(conflict.error.why, /drifted/u);
    await assert.rejects(
      () =>
        startFlow(() => ensureWorkflowCheckpoint(flowId, drifted, specFile, repo), {
          want: true,
        }),
      (err) => err instanceof FlowError && err.code === 'staged_flow_conflict'
    );

    const absent = await startFlow(() =>
      ensureWorkflowCheckpoint('flow_absent', def, specFile, repo)
    );
    assert.equal(absent.error.code, 'unknown_flow');
    assert.equal(absent.exit_code, 3);
  });
});

test('stage artifacts report code evidence and manifest paths cannot escape', async () => {
  await withIsolatedRepo((repo) => {
    const missing = catchErr(() => readVerifiedStageResult(path.join(repo, 'nope.json')));
    assert.equal(missing.code, 'invalid_stage_output:missing');
    assert.equal(missing.evidence.expected, 'a verified stage artifact on disk');

    const corruptPath = path.join(repo, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not json');
    const corrupt = catchErr(() => readVerifiedStageResult(corruptPath));
    assert.equal(corrupt.code, 'malformed_stage_output:json');
    assert.match(corrupt.evidence.nextSteps[0], /braid flow repair/u);

    const written = writeVerifiedStageResult('flow_1', 'dev', 'api', { a: 1 }, repo);
    assert.deepEqual(readVerifiedStageResult(written), { a: 1 });
  });

  const badPaths = [
    '../escape.json',
    '/etc/passwd',
    'C:\\Windows\\system32.json',
    '\\\\server\\share\\x.json',
  ];
  for (const bad of badPaths) {
    const err = catchErr(() =>
      validateStageManifestPaths({ stages: [{ key: 'dev', output: bad, tasks: [] }] })
    );
    assert.equal(err.code, 'invalid_stage_path', bad);
    assert.deepEqual(Object.keys(err.evidence).sort(), ['code', 'expected', 'nextSteps', 'why']);
  }
  assert.doesNotThrow(() =>
    validateStageManifestPaths({
      stages: [
        {
          key: 'dev',
          output: 'out/dev.json',
          tasks: [{ key: 't', artifact: 'a/b.json', script: 'scripts/run.sh' }],
        },
      ],
    })
  );
  const integrated = catchErr(() =>
    validateStagedWorkflowDefinition({
      stages: [{ key: 'dev', output: '../x', tasks: [{ key: 't', target: 'codex', prompt: 'x' }] }],
    })
  );
  assert.equal(integrated.code, 'invalid_stage_path');
});

test('artifact containment rejects symlinks that escape the workspace', async () => {
  await withIsolatedRepo((repo) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify({ leak: true }));
      const link = path.join(repo, 'escape');
      let linked = true;
      try {
        fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        linked = false; // Symlink privilege unavailable: skip only the escape assertion.
      }
      if (linked) {
        const err = catchErr(() =>
          repairArtifact({
            workspace: repo,
            artifact: 'escape/secret.json',
            baseChecksum: 'deadbeef',
            value: { leak: true },
          })
        );
        assert.equal(err.code, 'invalid_stage_output:artifact');
        assert.match(err.evidence.why, /symlink/u);
        assert.equal(err.evidence.code, 'invalid_stage_output:artifact');
      }
    } finally {
      fs.rmSync(outside, RM);
    }
  });
});

test('staged schema failure self-repairs once through the resumable conversation', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  try {
    const flowFile = path.join(repo, 'schema-repair.mjs');
    fs.writeFileSync(
      flowFile,
      [
        'export const workflow = {',
        '  stages: [',
        '    {',
        "      key: 'emit',",
        '      tasks: [',
        '        {',
        "          key: 'report',",
        "          target: 'codex',",
        '          readonly: true,',
        "          prompt: 'TRIGGER_SCHEMA_REPAIR',",
        '          schema: {',
        "            type: 'object',",
        "            required: ['items', 'ok'],",
        "            properties: { items: { type: 'array' }, ok: { type: 'boolean' } },",
        '          },',
        '        },',
        '      ],',
        '    },',
        '    {',
        "      key: 'use',",
        '      tasks: [',
        '        {',
        "          key: 'consume',",
        "          target: 'codex',",
        '          readonly: true,',
        "          prompt: 'OPEN_PR_STEP',",
        "          inputs: [{ stageKey: 'emit', taskKey: 'report' }],",
        '        },',
        '      ],',
        '    },',
        '  ],',
        '};',
        '',
      ].join('\n')
    );
    const started = runFlowBraid(
      ['flow', flowFile, '--json', '--prompt', 'repair the structured reply'],
      { cwd: repo }
    );
    assert.equal(started.code, 0, started.stderr);
    const flowId = JSON.parse(started.stdout).flow_id;
    const waited = runFlowBraid(['wait', flowId, '--timeout', '90s'], { cwd: repo });
    assert.equal(waited.code, 0, waited.stdout + waited.stderr);

    const previousHome = process.env.BRAID_HOME;
    const previousConfig = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_HOME = cfgDir;
    process.env.BRAID_CONFIG_DIR = cfgDir;
    const state = loadState(repo);
    if (previousHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = previousHome;
    if (previousConfig === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = previousConfig;
    const flow = state.jobs.find((j) => j.id === flowId);
    assert.equal(flow.status, 'done');
    const emit = state.jobs.find((j) => j.flow_id === flowId && j.flow_stage === 'emit');
    assert.ok(emit?.conversation_id, 'first turn must record a resumable conversation');
    const repairs = state.jobs.filter(
      (j) => j.flow_id === flowId && j.flow_role === 'report:schema-repair'
    );
    assert.equal(repairs.length, 1, 'exactly one repair attempt');
    assert.equal(repairs[0].continued_from, emit.id);
    assert.equal(repairs[0].conversation_id, emit.conversation_id);
    assert.equal(flow.workflow.tasks['emit/report'].schema_repair_attempted, true);
    assert.deepEqual(readVerifiedStageResult(flow.workflow.tasks['emit/report'].result_ref), {
      items: ['repaired'],
      ok: true,
    });
    assert.equal(flow.workflow.tasks['use/consume'].phase, 'done');
  } finally {
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('braid flow repair re-verifies an artifact through the CLI', () => {
  const repo = makeTempGitRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-c2-home-'));
  try {
    const abs = path.join(repo, 'artifact.json');
    fs.writeFileSync(abs, JSON.stringify({ ok: true }));
    const checksum = sha256(abs);

    const repairArgs = ['flow', 'repair', 'artifact.json'];
    const okRun = runBraidInHome([...repairArgs, checksum], { cwd: repo, home });
    assert.equal(okRun.code, 0, okRun.stderr);
    assert.match(okRun.stdout, /verified \(sha256 /u);

    const jsonRun = runBraidInHome([...repairArgs, checksum, '--json'], { cwd: repo, home });
    assert.equal(jsonRun.code, 0, jsonRun.stderr);
    assert.equal(JSON.parse(jsonRun.stdout).artifact, 'artifact.json');

    const mismatch = runBraidInHome([...repairArgs, 'deadbeef'], { cwd: repo, home });
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.stderr, /artifact_checksum_mismatch/u);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(home);
  }
});

test('staged schema self-repair fails once with stage, task and job trace evidence', () => {
  const repo = makeTempGitRepo();
  const cfgDir = `${repo}-braid-cfg`;
  const previousHome = process.env.BRAID_HOME;
  const previousConfig = process.env.BRAID_CONFIG_DIR;
  try {
    const flowFile = path.join(repo, 'schema-repair-fail.mjs');
    fs.writeFileSync(
      flowFile,
      [
        'export const workflow = {',
        '  stages: [',
        '    {',
        "      key: 'emit',",
        '      tasks: [',
        '        {',
        "          key: 'report',",
        "          target: 'codex',",
        '          readonly: true,',
        "          prompt: 'TRIGGER_SCHEMA_REPAIR',",
        '          schema: {',
        "            type: 'object',",
        "            required: ['items'],",
        "            properties: { items: { type: 'array', items: { type: 'number' } } },",
        '          },',
        '        },',
        '      ],',
        '    },',
        '  ],',
        '};',
        '',
      ].join('\n')
    );
    const started = runFlowBraid(['flow', flowFile, '--json', '--prompt', 'repair badly'], {
      cwd: repo,
    });
    assert.equal(started.code, 0, started.stderr);
    const flowId = JSON.parse(started.stdout).flow_id;
    const waited = runFlowBraid(['wait', flowId, '--timeout', '90s'], { cwd: repo });
    assert.equal(waited.code, 3, waited.stdout + waited.stderr);
    assert.match(
      waited.stdout,
      /Schema validation failed after self-repair \(stage emit task report job codex-/u
    );

    process.env.BRAID_HOME = cfgDir;
    process.env.BRAID_CONFIG_DIR = cfgDir;
    const state = loadState(repo);
    const flow = state.jobs.find((j) => j.id === flowId);
    assert.equal(flow.status, 'error');
    const repairs = state.jobs.filter(
      (j) => j.flow_id === flowId && j.flow_role === 'report:schema-repair'
    );
    assert.equal(repairs.length, 1, 'exactly one repair attempt ever');

    const trace = JSON.parse(fs.readFileSync(traceFilePath(flowId, repo), 'utf8'));
    const step = trace.steps.find((s) => s.stage === 'emit' && s.role === 'report');
    assert.ok(step, JSON.stringify(trace.steps));
    assert.equal(step.status, 'error');
    assert.equal(step.jobId, repairs[0].id);
    assert.match(step.summary, /stage emit task report/u);
  } finally {
    if (previousHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = previousHome;
    if (previousConfig === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = previousConfig;
    rmFlowDir(cfgDir);
    rmFlowDir(repo);
  }
});
