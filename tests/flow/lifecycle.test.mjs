import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { agent } from '../../src/flow/primitives.mjs';
import { validateJsonSchema } from '../../src/flow/schema.mjs';
import { loadState, updateState, workspaceStateDir } from '../helpers/state.mjs';
import { callTool } from '../helpers/mcp.mjs';
import {
  BIN,
  FAKE_FLOW_CLI,
  makeTempGitRepo,
  rmFlowDir,
  RM_OPTS,
  runFlowBraid,
} from '../helpers/flow.mjs';

function gitCommonDir(cwd) {
  const res = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  const raw = res.status === 0 ? res.stdout.trim() : '';
  if (!raw) return null;
  const abs = path.resolve(cwd, raw);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function repoIndexFilePath(commonDir, home) {
  const hash = createHash('sha256').update(commonDir).digest('hex').slice(0, 16);
  return path.join(home, 'repo-index', `${hash}.json`);
}

test('finishJob keeps launch order and ID-less wait stays pinned to latest job', async () => {
  const repo = makeTempGitRepo('braid-wait-pin-');
  const cfgDir = `${repo}-braid-cfg`;
  const prevHome = process.env.BRAID_HOME;
  try {
    const startA = runFlowBraid(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'TRIGGER_HANG_STEP'],
      { cwd: repo }
    );
    assert.equal(startA.code, 0, startA.stderr);
    const idA = JSON.parse(startA.stdout).job_id;

    const startB = runFlowBraid(
      ['send', '--to', 'agy', '--readonly', '--json', '--prompt', 'TRIGGER_HANG_STEP'],
      { cwd: repo }
    );
    assert.equal(startB.code, 0, startB.stderr);
    const idB = JSON.parse(startB.stdout).job_id;

    try {
      // Launch ID-less wait (targets latest-launched B); cancel A mid-wait so A finishes first!
      const waitChild = spawn(process.execPath, [BIN, 'wait', '--timeout', '1200ms'], {
        cwd: repo,
        env: {
          ...process.env,
          BRAID_BIN: BIN,
          AGY_BIN: FAKE_FLOW_CLI,
          BRAID_HOME: cfgDir,
          BRAID_CONFIG_DIR: cfgDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      waitChild.stdout.on('data', (c) => (out += c.toString('utf8')));
      const closed = new Promise((resolve) => waitChild.once('close', resolve));

      await new Promise((r) => setTimeout(r, 250));
      assert.equal(runFlowBraid(['cancel', idA], { cwd: repo }).code, 0);

      const exitCode = await closed;
      assert.equal(exitCode, 2, `expected ID-less wait to stay pinned to running B, got: ${out}`);
      assert.equal(JSON.parse(out).job_id, idB);

      process.env.BRAID_HOME = cfgDir;
      const ids = (loadState(repo).jobs || []).map((j) => j.id);
      assert.deepEqual(ids, [idA, idB], 'state.jobs must remain in launch order');
    } finally {
      runFlowBraid(['cancel', idA], { cwd: repo });
      runFlowBraid(['cancel', idB], { cwd: repo });
    }
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    fs.rmSync(repo, RM_OPTS);
    fs.rmSync(cfgDir, RM_OPTS);
  }
});

test('upfront schema validation, schema: false, and cwd worktree override', () => {
  assert.throws(
    () => agent('codex/gpt-6.2-sol', { schema: { anyOf: [{ type: 'string' }] } }),
    /Invalid schema definition.*unsupported schema keyword "anyOf"/
  );

  const repo = makeTempGitRepo('braid-upfront-');
  const wtDir = path.join(os.tmpdir(), `braid-wt-cwd-${Date.now()}`);
  const cfgDir = `${repo}-braid-cfg`;
  const prevHome = process.env.BRAID_HOME;
  try {
    assert.equal(
      spawnSync('git', ['worktree', 'add', '-q', '-b', 'wt-cwd', wtDir], { cwd: repo }).status,
      0
    );
    const checkFlow = path.join(repo, 'check.mjs');
    fs.writeFileSync(
      checkFlow,
      [
        "import assert from 'node:assert/strict';",
        "import { agent } from 'braid/flow';",
        `const wtPath = ${JSON.stringify(wtDir)};`,
        "const coder = agent('agy/gemini-4-hydrogen');",
        "const presetFalse = agent('codex/gpt-6.2-sol', { readonly: true, schema: false });",
        "const normal = agent('codex/gpt-6.2-sol', { readonly: true });",
        'export default async ({ prompt }) => {',
        '  await assert.rejects(',
        '    () => normal.run(prompt, { schema: { oneOf: [{ type: "string" }] } }),',
        '    /Invalid schema definition.*oneOf/',
        '  );',
        '  await assert.rejects(() => presetFalse.run(prompt), /Structured output validation/);',
        '  await assert.rejects(',
        '    () => normal.run(prompt, { schema: false }),',
        '    /Structured output validation/',
        '  );',
        "  const wtSession = await coder.run('CODER_DEV_TASK', { cwd: wtPath });",
        '  assert.equal(wtSession.cwd, wtPath);',
        "  assert.equal(wtSession.touches('src/feature.js'), true);",
        '  assert.match(wtSession.diff, /feat-v0/);',
        '  return "CHECKS_OK";',
        '};',
      ].join('\n')
    );
    const res = runFlowBraid(['flow', checkFlow, '--foreground', '--prompt', 'go'], { cwd: repo });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /CHECKS_OK/);
    assert.equal(
      fs.existsSync(path.join(repo, 'src', 'feature.js')),
      false,
      'worktree cwd override must not write to main repo'
    );
    assert.equal(fs.existsSync(path.join(wtDir, 'src', 'feature.js')), true);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    spawnSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo });
    fs.rmSync(wtDir, RM_OPTS);
    fs.rmSync(repo, RM_OPTS);
    fs.rmSync(cfgDir, RM_OPTS);
  }
});

test('absolute --config resolves once and preserves the explicit flow specifier', () => {
  const repo = makeTempGitRepo('braid-config-abs-');
  const cfgDir = `${repo}-braid-cfg`;
  const prevHome = process.env.BRAID_HOME;
  let flowId;
  try {
    process.env.BRAID_HOME = cfgDir;
    const relCfg = path.join(repo, 'rel-cfg.json');
    fs.writeFileSync(relCfg, '{}\n');
    const customDir = path.join(repo, 'custom');
    fs.mkdirSync(customDir, { recursive: true });
    const blockedFlow = path.join(customDir, 'my-blocked.mjs');
    fs.writeFileSync(
      blockedFlow,
      'export default async () => ({ blocked: true, text: "HALTED" });\n'
    );
    const runRes = runFlowBraid(
      ['flow', './custom/my-blocked.mjs', '--config', 'rel-cfg.json', '--json', '--prompt', 'go'],
      { cwd: repo }
    );
    assert.equal(runRes.code, 0, runRes.stderr);
    const { flow_id: runFlowId } = JSON.parse(runRes.stdout);
    flowId = runFlowId;
    const waitRes = runFlowBraid(['wait', flowId, '--timeout', '45s'], { cwd: repo });
    assert.equal(waitRes.code, 5);
    const flowJob = (loadState(repo).jobs || []).find((j) => j.id === flowId);
    const specOnDisk = JSON.parse(fs.readFileSync(flowJob.spec_file, 'utf8'));
    assert.equal(
      fs.realpathSync.native(specOnDisk.explicit_config_path),
      fs.realpathSync.native(path.resolve(repo, 'rel-cfg.json'))
    );
    const obs = JSON.parse(runFlowBraid(['observe', flowId], { cwd: repo }).stdout);
    assert.ok(
      obs.recovery.rerun.includes(path.join('custom', 'my-blocked.mjs')),
      'rerun must keep explicit .mjs path'
    );
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    // A blocked flow's detached worker can still be flushing state into cfgDir;
    // cancel it (best effort) so teardown does not race with a live writer.
    if (flowId) runFlowBraid(['cancel', flowId], { cwd: repo });
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('flow spawn checks cancel marker & live git common-dir (ignoring stale repo-index)', () => {
  const repoA = makeTempGitRepo('braid-live-a-');
  const repoB = makeTempGitRepo('braid-live-b-');
  const cfgDir = `${repoA}-braid-cfg`;
  const prevHome = process.env.BRAID_HOME;
  try {
    process.env.BRAID_HOME = cfgDir;
    const jobsDir = path.join(workspaceStateDir(repoA), 'jobs');
    const specFile = path.join(jobsDir, 'flow-live.spec.json');
    fs.writeFileSync(specFile, '{}\n');
    updateState((s) => {
      s.jobs.push({
        id: 'flow-live',
        target: 'flow',
        status: 'running',
        pid: process.pid,
        started_at: new Date().toISOString(),
        spec_file: specFile,
        result_file: path.join(jobsDir, 'flow-live.result.md'),
        log_file: path.join(jobsDir, 'flow-live.log'),
      });
    }, repoA);

    // Poison repo-index.json with repoB to prove flow spawn uses live git common-dir, not index!
    const indexFile = repoIndexFilePath(gitCommonDir(repoA), cfgDir);
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      JSON.stringify({
        common_git_dir: gitCommonDir(repoA),
        trajectories: [{ workspace_root: repoB, trajectory_dir: workspaceStateDir(repoB) }],
      })
    );
    delete process.env.BRAID_HOME;

    const rosterFile = path.join(jobsDir, 'flow-live.roster.json');
    fs.writeFileSync(
      rosterFile,
      JSON.stringify({
        flow_id: 'flow-live',
        repo_root: repoA,
        owner_pid: process.pid,
        workers: { worker: { name: 'worker', target: 'agy', readonly: true } },
      })
    );
    const env = { BRAID_FLOW_ROSTER: rosterFile, BRAID_HOME: cfgDir, BRAID_CONFIG_DIR: cfgDir };
    const poisoned = runFlowBraid(['flow', 'spawn', 'worker', '--prompt', 'hi'], {
      cwd: repoB,
      env,
    });
    assert.notEqual(poisoned.code, 0);
    assert.match(poisoned.stderr, /outside repository family/);

    // Creating .cancel marker on running flow immediately rejects spawn
    fs.writeFileSync(`${specFile}.cancel`, new Date().toISOString());
    const canceling = runFlowBraid(['flow', 'spawn', 'worker', '--prompt', 'hi'], {
      cwd: repoA,
      env,
    });
    assert.notEqual(canceling.code, 0);
    assert.match(canceling.stderr, /cancellation is in progress/);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    fs.rmSync(repoA, RM_OPTS);
    fs.rmSync(repoB, RM_OPTS);
    fs.rmSync(cfgDir, RM_OPTS);
  }
});

test('schema boolean & object additionalProperties, upfront checks, MCP guards', async () => {
  assert.equal(validateJsonSchema(123, true).ok, true);
  assert.equal(validateJsonSchema(123, false).ok, false);

  const objSchema = {
    type: 'object',
    properties: { ok: { type: 'boolean' }, forbidden: false },
    additionalProperties: { type: 'integer' },
  };
  assert.equal(validateJsonSchema({ ok: true, count: 5 }, objSchema).ok, true);
  assert.equal(validateJsonSchema({ ok: true, forbidden: 1 }, objSchema).ok, false);
  assert.equal(validateJsonSchema({ ok: true, extra: 'bad' }, objSchema).ok, false);

  // Upfront schema check fails even when optional property with unsupported keyword is absent!
  const hiddenUnsupported = {
    type: 'object',
    properties: { unused: { oneOf: [{ type: 'string' }] } },
  };
  const check = validateJsonSchema({}, hiddenUnsupported);
  assert.equal(check.ok, false);
  assert.match(check.errors[0], /unsupported schema keyword "oneOf"/);

  // MCP braid_flow reports a missing flow without touching another workspace.
  const repo = makeTempGitRepo('braid-mcp-guard-');
  const cfgDir = `${repo}-braid-cfg`;
  try {
    const guarded = await callTool(
      BIN,
      'braid_flow',
      {
        cwd: repo,
        action: 'status',
        id: 'missing-flow',
      },
      { env: { ...process.env, BRAID_HOME: cfgDir, BRAID_CONFIG_DIR: cfgDir } }
    );
    assert.equal(guarded.isError, true);
    assert.match(guarded.content[0].text, /no flow "missing-flow"/u);
  } finally {
    fs.rmSync(repo, RM_OPTS);
    fs.rmSync(cfgDir, RM_OPTS);
  }
});

test('braid flow --wait, dirty-file turnDiff/touches, and flag rejection', () => {
  const repo = makeTempGitRepo('braid-flow-wait-');
  const cfgDir = `${repo}-braid-cfg`;
  try {
    // Commit src/feature.js, then leave it dirty (` M`) before launching the flow
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = "committed";\n');
    spawnSync('git', ['add', 'src/feature.js'], { cwd: repo });
    spawnSync('git', ['commit', '-q', '-m', 'add feature.js'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'src', 'feature.js'), 'export const feature = "pre-dirty";\n');

    const flowPath = path.join(repo, 'quick.mjs');
    fs.writeFileSync(
      flowPath,
      [
        "import assert from 'node:assert/strict';",
        "import { agent, refine } from 'braid/flow';",
        "const coder = agent('agy/gemini-4-hydrogen');",
        "const reviewer = agent('codex/gpt-6.2-sol', { readonly: true });",
        'export default async () => {',
        "  let session = await coder.run('CODER_DEV_TASK', { stage: 'dev' });",
        "  assert.equal(session.touches('src/feature.js'), true);",
        '  assert.match(session.turnDiff, /feat-v0/);',
        '  session = await refine(session, {',
        '    evaluator: reviewer,',
        "    criteria: 'SIMPLIFY_CRITERIA',",
        '    maxRounds: 2,',
        "    stage: 'review',",
        '  });',
        '  assert.equal(session.passed, true);',
        "  assert.equal(session.touches('src/feature.js'), true);",
        '  assert.match(session.turnDiff, /SIMPLE_V3/);',
        '  return `INLINE_FLOW_OK: rounds=${session.rounds}`;',
        '};',
      ].join('\n')
    );

    const badJson = runFlowBraid(['flow', flowPath, '--wait', '--json', '--prompt', 'hi'], {
      cwd: repo,
    });
    assert.notEqual(badJson.code, 0);
    assert.match(badJson.stderr, /cannot combine `--wait` and `--json`/);

    const badFg = runFlowBraid(['flow', flowPath, '--wait', '--foreground', '--prompt', 'hi'], {
      cwd: repo,
    });
    assert.notEqual(badFg.code, 0);
    assert.match(badFg.stderr, /cannot combine `--wait` and `--foreground`/);

    const ok = runFlowBraid(['flow', flowPath, '--wait', '--prompt', 'Check inline wait'], {
      cwd: repo,
    });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stderr, /\[braid\] flow flow-.* started/);
    assert.match(ok.stdout, /INLINE_FLOW_OK: rounds=1/);
    assert.match(ok.stdout, /\[braid flow profile:/);
  } finally {
    fs.rmSync(repo, RM_OPTS);
    fs.rmSync(cfgDir, RM_OPTS);
  }
});
