import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { settleFlowDescendants } from '../../src/commands/lifecycle.mjs';
import { agent } from '../../src/flow/primitives.mjs';
import { awaitDetachedJob, runWithFlowContext } from '../../src/flow/runtime.mjs';
import { runStagedWorkflow } from '../../src/flow/staged-runner.mjs';
import { validateJsonSchema } from '../../src/flow/schema.mjs';
import { loadState, updateState, workspaceStateDir } from '../../src/job-store.mjs';
import { callTool } from '../../src/mcp/tools.mjs';
import { clearRepoFamilyCaches, gitCommonDir, repoIndexFilePath } from '../../src/repo-family.mjs';
import { wireWorkerCancelSignal } from '../../src/worker-shared.mjs';
import { mockWorkerTable, withTempWorkspace } from '../helpers/sidebar.mjs';
import {
  BIN,
  FAKE_FLOW_CLI,
  makeTempGitRepo,
  rmFlowDir,
  RM_OPTS,
  runFlowBraid,
} from '../helpers/flow.mjs';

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

test('owner watchdog, corrupt sibling teardown error, and absolute --config', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-watchdog-'));
  const repo = makeTempGitRepo('braid-teardown-');
  const wtDir = path.join(os.tmpdir(), `braid-wt-${Date.now()}`);
  const cfgDir = `${repo}-braid-cfg`;
  const prevHome = process.env.BRAID_HOME;
  let flowId;
  try {
    // 1. Owner-death watchdog fires on dead PID and mismatched identity
    const specFile = path.join(tmp, 'w.spec.json');
    const gDead = wireWorkerCancelSignal(specFile, null, {
      ownerPid: 999999,
      isPidAlive: () => false,
    });
    gDead.checkCancel();
    assert.equal(gDead.controller.signal.aborted, true, 'dead ownerPid must abort');
    gDead.dispose();

    const gReused = wireWorkerCancelSignal(specFile, null, {
      ownerPid: 4242,
      ownerIdentity: { pid: 4242, born: '2026-01-01T00:00:00Z' },
      isPidAlive: () => true,
      getProcessIdentity: () => ({ pid: 4242, born: '2026-01-01T00:00:05Z' }),
      platform: 'darwin',
    });
    gReused.checkCancel();
    assert.equal(gReused.controller.signal.aborted, true, 'reused owner PID must abort');
    gReused.dispose();

    // 2. Sibling worktree with corrupt state.json fails teardown settlement honestly
    const wtAdd = spawnSync('git', ['worktree', 'add', '-q', '-b', 'wt-corrupt', wtDir], {
      cwd: repo,
    });
    assert.equal(wtAdd.status, 0);
    process.env.BRAID_HOME = cfgDir;
    clearRepoFamilyCaches();
    // Missing state.json in worktree is valid empty -> ok: true
    assert.equal((await settleFlowDescendants('flow-x', repo, 100)).ok, true);
    // Corrupt existing state.json in worktree -> ok: false
    const wtStateFile = path.join(workspaceStateDir(wtDir), 'state.json');
    fs.writeFileSync(wtStateFile, '{corrupt json!!!');
    const badSettle = await settleFlowDescendants('flow-x', repo, 100);
    assert.equal(badSettle.ok, false);
    assert.ok(badSettle.failed.some((e) => e.error.includes('unreadable trajectory state')));
    fs.unlinkSync(wtStateFile);

    // 3. Relative --config resolves once to absolute path + explicit flow_specifier preserved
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
    spawnSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo });
    rmFlowDir(wtDir);
    rmFlowDir(tmp);
    rmFlowDir(repo);
    rmFlowDir(cfgDir);
  }
});

test('owner cancel probe lifecycle avoids repeated startup and late abort', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-owner-probe-'));
  const specFile = path.join(tmp, 'owner.spec.json');
  let now = 0;
  let probes = 0;
  let resolveProbe;
  const identity = { pid: 4242, born: '2026-01-01T00:00:00Z' };
  try {
    const guard = wireWorkerCancelSignal(specFile, null, {
      ownerPid: identity.pid,
      ownerIdentity: identity,
      isPidAlive: () => true,
      getProcessIdentityAsync: () => {
        probes += 1;
        return new Promise((resolve) => {
          resolveProbe = resolve;
        });
      },
      now: () => now,
      identityRecheckMs: 5_000,
      pollMs: 60_000,
    });

    const first = guard.checkCancel();
    assert.equal(probes, 1, 'the first owner check may start one identity probe');
    guard.checkCancel();
    assert.equal(probes, 1, 'an in-flight identity probe must be shared');

    fs.writeFileSync(`${specFile}.cancel`, 'cancel\n');
    guard.checkCancel();
    assert.equal(
      guard.controller.signal.aborted,
      true,
      'the cancel marker is independent of identity'
    );
    resolveProbe(identity);
    await first;
    guard.dispose();

    fs.unlinkSync(`${specFile}.cancel`);
    const cadenceStart = probes;
    const cadence = wireWorkerCancelSignal(specFile, null, {
      ownerPid: identity.pid,
      ownerIdentity: identity,
      isPidAlive: () => true,
      getProcessIdentityAsync: async () => {
        probes += 1;
        return identity;
      },
      now: () => now,
      identityRecheckMs: 5_000,
      pollMs: 60_000,
    });
    await cadence.checkCancel();
    now = 4_999;
    await cadence.checkCancel();
    assert.equal(
      probes,
      cadenceStart + 1,
      'steady-state ticks must not restart identity probes every second'
    );
    now = 5_000;
    await cadence.checkCancel();
    assert.equal(
      probes,
      cadenceStart + 2,
      'identity may be rechecked after the bounded reuse interval'
    );
    try {
      now = 9_900;
      cadence.observeOwner([identity]);
      now = 10_000;
      await cadence.checkCancel();
      assert.equal(probes, cadenceStart + 2, 'tree scan already confirmed the owner');
      cadence.observeOwner([]);
      cadence.observeOwner([identity, identity]);
      cadence.observeOwner([{ pid: identity.pid }]);
      cadence.observeOwner([{ ...identity, born: 'invalid' }]);
      assert.equal(cadence.controller.signal.aborted, false, 'unknown identity is not reuse');
      now = 14_900;
      await cadence.checkCancel();
      assert.equal(probes, cadenceStart + 3, 'missing row must not suppress rechecks');
      cadence.observeOwner([{ ...identity, born: '2026-01-02T00:00:00Z' }]);
      assert.equal(cadence.controller.signal.aborted, true);
    } finally {
      cadence.dispose();
    }
  } finally {
    fs.rmSync(tmp, RM_OPTS);
  }

  let resolveLate;
  const late = wireWorkerCancelSignal(specFile, null, {
    ownerPid: identity.pid,
    ownerIdentity: identity,
    isPidAlive: () => true,
    getProcessIdentityAsync: () =>
      new Promise((resolve) => {
        resolveLate = resolve;
      }),
    now: () => now,
    pollMs: 60_000,
  });
  const pending = late.checkCancel();
  await Promise.resolve();
  late.dispose();
  resolveLate({ ...identity, born: '2026-01-01T00:00:05Z' });
  await pending;
  assert.equal(
    late.controller.signal.aborted,
    false,
    'a disposed probe cannot cancel a later lifecycle'
  );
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
    const indexFile = repoIndexFilePath(gitCommonDir(repoA));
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
  try {
    const guarded = await callTool(BIN, 'braid_flow', {
      cwd: repo,
      action: 'status',
      id: 'missing-flow',
    });
    assert.equal(guarded.isError, true);
    assert.match(guarded.content[0].text, /no flow "missing-flow"/u);
  } finally {
    fs.rmSync(repo, RM_OPTS);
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

test('07-6: parallel Flow waits share due checks across separate timer callbacks', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const file = path.join(workspaceStateDir(repo), 'state.json');
    const born = '2026-01-01T00:00:00Z';
    const jobs = ['a', 'b', 'c'].map((id) => ({
      id,
      pid: process.pid,
      status: 'running',
      started_at: born,
      worker_identity: null,
    }));
    const save = () => fs.writeFileSync(file, JSON.stringify({ workspace_root: repo, jobs }));
    const wakes = [];
    const timers = t.mock.method(globalThis, 'setTimeout', (cb) => wakes.push(cb));
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    let reads = 0;
    mockWorkerTable(t, () => {
      reads++;
      return born;
    });
    const wait = (id) => awaitDetachedJob(id, repo, () => false);
    const ctx = { root: repo };
    // 三个子任务先发布 PID，随后同一份 state.json 补齐登记。每个心跳是独立回调。
    save();
    const children = runWithFlowContext(ctx, () => jobs.map((j) => wait(j.id)));
    const tick = async (ms) => {
      clock += ms;
      for (const wake of wakes.splice(0)) {
        await Promise.resolve();
        wake();
      }
    };
    try {
      assert.equal(reads, 0);
      for (const job of jobs) job.worker_identity = { pid: process.pid, born };
      save();
      await tick(200);
      assert.equal(reads, 1);
      await tick(5000);
      assert.equal(reads, 2);
      await tick(200);
      assert.equal(reads, 2);
      jobs[1].workflow = { execution_seq: 2 };
      save();
      await tick(200);
      assert.equal(reads, 3, 'a replacement must not wait for peer expiry');
      await tick(5000);
      assert.equal(reads, 4);
      jobs[0].status = 'done';
      save();
      await tick(200);
      assert.equal((await children[0]).status, 'done');
      jobs[0].status = 'running';
      save();
      children.push(runWithFlowContext(ctx, () => wait('a')));
      assert.equal(reads, 5, 'a finished waiter must release its evidence');
      children.push(runWithFlowContext({ root: repo }, () => wait('a')));
      assert.equal(reads, 6, 'another Flow owns a separate snapshot');
    } finally {
      for (const job of jobs) job.status = 'done';
      save();
      await tick(200);
      timers.mock.restore();
      await Promise.all(children);
    }
    assert.equal(wakes.length, 0);
  });
});

test('07-6: Flow cancellation rechecks a previously matched PID before signaling', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const born = '2026-01-01T00:00:00Z';
    const job = {
      id: 'child',
      target: 'dsh',
      pid: process.pid,
      status: 'running',
      started_at: born,
      worker_started_at: born,
      worker_identity: { pid: process.pid, born },
      spec_file: path.join(dir, 'jobs', 'child.spec.json'),
    };
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({ workspace_root: repo, jobs: [job] })
    );
    const signals = [];
    t.mock.method(process, 'kill', (_pid, signal) => {
      if (signal !== 0) signals.push(signal);
    });
    const controller = new AbortController();
    let reads = 0;
    mockWorkerTable(t, () => {
      reads++;
      return controller.signal.aborted ? '2026-01-01T00:01:00Z' : born;
    });
    const waiting = runWithFlowContext({ root: repo }, () =>
      awaitDetachedJob(job.id, repo, () => controller.signal.aborted, [controller.signal])
    );
    assert.equal(reads, 1);
    controller.abort();
    await assert.rejects(waiting, { reason: 'canceled' });
    assert.ok(reads > 1);
    assert.deepEqual(signals, []);
    assert.equal(fs.existsSync(job.spec_file + '.cancel'), false);
    assert.equal(loadState(repo).jobs[0].status, 'crashed');
  });
});

test('07-6: Flow awaitDetachedJob and runStagedWorkflow bound OS table reads', async (t) => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const jobsDir = path.join(dir, 'jobs');
    const stateFile = path.join(dir, 'state.json');
    const born = '2026-01-01T00:00:00Z';

    let reads = 0;
    mockWorkerTable(t, () => {
      reads += 1;
      return born;
    });

    // 1. Ad-hoc Flow awaitDetachedJob: 650ms running child crosses 3+ 200ms fallbacks with 1 read.
    const childSpec = path.join(jobsDir, 'child-1.spec.json');
    const childResult = path.join(jobsDir, 'child-1.result.md');
    fs.writeFileSync(childSpec, '{}\n');
    const runningChild = {
      id: 'child-1',
      target: 'dsh',
      status: 'running',
      started_at: born,
      pid: process.pid,
      worker_started_at: born,
      worker_identity: { pid: process.pid, born },
      spec_file: childSpec,
      result_file: childResult,
    };
    fs.writeFileSync(stateFile, JSON.stringify({ workspace_root: repo, jobs: [runningChild] }));

    const finishTimer = setTimeout(() => {
      fs.writeFileSync(childResult, 'DONE_OK\n');
      const tmp = `${stateFile}.tmp-done`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({
          workspace_root: repo,
          jobs: [{ ...runningChild, status: 'done', finished_at: new Date().toISOString() }],
        })
      );
      fs.renameSync(tmp, stateFile);
    }, 650);
    try {
      const res = await awaitDetachedJob('child-1', repo, () => false, []);
      assert.equal(res.status, 'done');
      assert.equal(
        reads,
        1,
        `expected 1 OS table read during 650ms awaitDetachedJob, got ${reads}`
      );
    } finally {
      clearTimeout(finishTimer);
    }

    // 2. Staged workflow runner: 700ms running child crosses 2+ 250ms fallbacks with 1 read.
    reads = 0;
    const flowSpec = path.join(jobsDir, 'flow-staged-1.spec.json');
    const stageChildSpec = path.join(jobsDir, 'stage-child-1.spec.json');
    const stageChildResult = path.join(jobsDir, 'stage-child-1.result.md');
    fs.writeFileSync(stageChildSpec, '{}\n');
    const rawWorkflow = {
      stages: [
        {
          key: 'plan',
          title: 'Plan',
          tasks: [{ key: 't1', target: 'dsh', prompt: 'p' }],
        },
      ],
    };
    fs.writeFileSync(flowSpec, JSON.stringify({ prompt: 'go', cwd: repo }) + '\n');
    const stageChild = {
      id: 'stage-child-1',
      target: 'dsh',
      flow_id: 'flow-staged-1',
      parent_job_id: 'flow-staged-1',
      status: 'running',
      started_at: born,
      pid: process.pid,
      worker_started_at: born,
      worker_identity: { pid: process.pid, born },
      spec_file: stageChildSpec,
      result_file: stageChildResult,
    };
    const flowJob = {
      id: 'flow-staged-1',
      target: 'flow',
      status: 'running',
      started_at: born,
      pid: process.pid,
      worker_started_at: born,
      worker_identity: { pid: process.pid, born },
      spec_file: flowSpec,
      workflow: {
        version: 1,
        phase: 'running',
        execution_seq: 1,
        waiting_stage: null,
        waiting_stages: [],
        pools: {},
        stages: [
          {
            key: 'plan',
            title: 'Plan',
            requires_approval: false,
            verify_gate: null,
            depends_on: [],
            phase: 'running',
            approved_at: null,
            approved_via: null,
            error: null,
            started_at: born,
            finished_at: null,
            readonly: false,
            worktrees: [],
          },
        ],
        tasks: {
          'plan/t1': {
            stage_key: 'plan',
            task_key: 't1',
            target: 'dsh',
            pool: null,
            phase: 'running',
            job_id: 'stage-child-1',
            result_ref: null,
            error: null,
          },
        },
        error: null,
      },
    };
    // Let ensureWorkflowCheckpoint hash match rawWorkflow cleanly by validating first.
    const { validateStagedWorkflowDefinition } = await import('../../src/flow/staged.mjs');
    flowJob.workflow.definition_hash = validateStagedWorkflowDefinition(rawWorkflow).definitionHash;
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ workspace_root: repo, jobs: [flowJob, stageChild] })
    );

    const stagedTimer = setTimeout(() => {
      fs.writeFileSync(stageChildResult, 'STAGED_CHILD_OK\n');
      const current = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      for (const j of current.jobs) {
        if (j.id === 'stage-child-1') {
          j.status = 'done';
          j.finished_at = new Date().toISOString();
        }
      }
      const tmp = `${stateFile}.tmp-staged`;
      fs.writeFileSync(tmp, JSON.stringify(current));
      fs.renameSync(tmp, stateFile);
    }, 700);
    try {
      const outcome = await runStagedWorkflow({
        flowJobId: 'flow-staged-1',
        job: flowJob,
        spec: { prompt: 'go', cwd: repo },
        rawWorkflow,
        root: repo,
        signal: new AbortController().signal,
        trace: null,
        ctx: null,
      });
      assert.equal(outcome.kind, 'staged_done');
      assert.equal(
        reads,
        1,
        `expected 1 OS table read during 700ms runStagedWorkflow, got ${reads}`
      );
    } finally {
      clearTimeout(stagedTimer);
    }
  });
});

test('settleFlowDescendants exits immediately on terminal :tree unconfirmed cleanup', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const dir = workspaceStateDir(repo);
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        workspace_root: repo,
        jobs: [
          {
            id: 'child-tree-fail',
            flow_id: 'flow-tree-1',
            parent_job_id: 'flow-tree-1',
            target: 'codex',
            status: 'done',
            pid: 999999,
            tree_cleanup: { confirmed: false, reason: 'incomplete_snapshot' },
          },
        ],
      })
    );
    let sleepCalls = 0;
    let tableAsyncCalls = 0;
    const settled = await settleFlowDescendants('flow-tree-1', repo, 5000, {
      kill() {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
      tableAsync: async () => {
        tableAsyncCalls++;
        return [];
      },
      sleep: async () => {
        sleepCalls++;
      },
    });
    assert.equal(settled.ok, false);
    assert.deepEqual(settled.remaining, ['child-tree-fail:tree']);
    assert.equal(sleepCalls, 0);
    assert.equal(tableAsyncCalls, 0);
  });
});
