import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appTools, callTool, rpcSync } from '../helpers/mcp.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace, withTempWorkspaces } from '../helpers/sidebar.mjs';
import { stateFilePath, workspaceTrajectoryDir } from '../helpers/state.mjs';

function fakeEnv() {
  return {
    BRAID_ROUTING_DEPTH: '0',
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
    BRAID_CALLER_HOST: '',
  };
}

function mcpEnv(home) {
  return {
    ...process.env,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_ROUTING_DEPTH: '0',
    AGY_BIN: FAKE_FILES.agy,
    CODEX_BIN: FAKE_FILES.codex,
    CLAUDE_BIN: FAKE_FILES.claude,
    DSH_BIN: FAKE_FILES.dsh,
    GROK_BIN: FAKE_FILES.grok,
    BRAID_CALLER_HOST: '',
    BRAID_CALLER_SESSION_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
  };
}

function readRoutingStateFile(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { sessions: {}, cooldowns: {} };
    throw error;
  }
}

function outsideGitTempDir(prefix) {
  let candidate = os.tmpdir();
  for (let i = 0; i < 8; i += 1) {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: candidate,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) return fs.mkdtempSync(path.join(candidate, prefix));
    candidate = path.dirname(r.stdout.trim());
  }
  throw new Error('could not find a directory outside any git repository');
}

test('CLI braid route --json evaluates layered routing offline', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          scenarios: { review: { allow: ['agy', 'codex'] } },
          denyPatterns: ['forbidden'],
        },
      })
    );
    fs.mkdirSync(path.join(repo, '.braid'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.braid', 'config.json'),
      JSON.stringify({
        routing: {
          scenarios: { review: { requireIsolation: 'readonly' } },
          denyPatterns: ['local-block'],
        },
      })
    );
    const env = fakeEnv();
    const ok = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'review auth module'],
      { cwd: repo, home, env }
    );
    assert.equal(ok.code, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.decision, 'suggest');
    assert.equal(parsed.scenario, 'review');
    assert.equal(parsed.mode, 'suggest');
    assert.equal(parsed.required_isolation, 'readonly');
    assert.equal(parsed.recommended.target, 'agy');
    assert.equal(parsed.recommended.model, 'gemini-4-hydrogen-medium');
    assert.equal(parsed.recommended.effort, 'medium');
    assert.deepEqual(parsed.recommended.isolation_options, ['readonly', 'worktree']);

    const blocked = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'run local-block now'],
      { cwd: repo, home, env }
    );
    assert.equal(blocked.code, 0, blocked.stderr);
    const blockedParsed = JSON.parse(blocked.stdout);
    assert.equal(blockedParsed.decision, 'keep_local');
    assert.ok(blockedParsed.matched_rules.includes('deny_pattern:local-block'));

    const globalBlocked = runBraidInHome(['route', '--json', '--prompt', 'please FORBIDDEN'], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(globalBlocked.code, 0, globalBlocked.stderr);
    assert.ok(JSON.parse(globalBlocked.stdout).matched_rules.includes('deny_pattern:forbidden'));

    const secret = 'ghp_' + 'b'.repeat(24);
    const secretRun = runBraidInHome(['route', '--json', '--prompt', `token ${secret}`], {
      cwd: repo,
      home,
      env,
    });
    assert.equal(secretRun.code, 0, secretRun.stderr);
    const secretParsed = JSON.parse(secretRun.stdout);
    assert.equal(secretParsed.redaction.has_secrets, true);
    assert.equal(secretRun.stdout.includes(secret), false);

    const nonGit = outsideGitTempDir('braid-route-nongit-');
    try {
      const wtRun = runBraidInHome(['route', '--worktree', '--json', '--prompt', 'edit file'], {
        cwd: nonGit,
        home,
        env,
      });
      assert.equal(wtRun.code, 0, wtRun.stderr);
      const wtParsed = JSON.parse(wtRun.stdout);
      assert.equal(wtParsed.decision, 'keep_local');
      assert.equal(wtParsed.required_isolation, 'worktree');
      assert.ok(
        wtParsed.excluded.some((item) => item.reasons.includes('worktree_requires_git_repo'))
      );
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

test('MCP braid_route excludes the caller host from its own candidates', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: { scenarios: { review: { candidates: ['codex'], allow: ['codex'] } } },
      })
    );
    const env = mcpEnv(home);
    const toolRes = await callTool(
      'braid',
      'braid_route',
      { cwd: repo, scenario: 'review', prompt: 'review it' },
      { env }
    );
    assert.equal(toolRes.isError, false, toolRes.content[0].text);
    const payload = JSON.parse(toolRes.content[0].text);
    assert.equal(payload.decision, 'suggest');
    assert.equal(payload.recommended.target, 'codex');

    const selfRes = await callTool(
      'braid',
      'braid_route',
      { cwd: repo, scenario: 'review', prompt: 'review it', caller_host: 'codex' },
      { env }
    );
    assert.equal(selfRes.isError, false, selfRes.content[0].text);
    const selfPayload = JSON.parse(selfRes.content[0].text);
    assert.equal(selfPayload.decision, 'keep_local');
    assert.ok(
      selfPayload.excluded.some(
        (item) => item.target === 'codex' && item.reasons.includes('caller_host_self')
      )
    );
  });
});

test('routing depth locks at nested levels and worker children receive depth + 1', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: { mode: 'auto_safe', candidates: ['agy'], autoSafeScenarios: ['review'] },
      })
    );

    const locked = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'audit'],
      { cwd: repo, home, env: { ...fakeEnv(), BRAID_ROUTING_DEPTH: '1' } }
    );
    assert.equal(locked.code, 0, locked.stderr);
    const lockedParsed = JSON.parse(locked.stdout);
    assert.equal(lockedParsed.decision, 'keep_local');
    assert.deepEqual(lockedParsed.matched_rules, ['nested_depth_locked']);
    assert.equal(lockedParsed.routing_depth, 1);

    const overflow = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'audit'],
      { cwd: repo, home, env: { ...fakeEnv(), BRAID_ROUTING_DEPTH: '99999999999999999999' } }
    );
    assert.equal(overflow.code, 0, overflow.stderr);
    const overflowParsed = JSON.parse(overflow.stdout);
    assert.equal(overflowParsed.decision, 'keep_local');
    assert.deepEqual(overflowParsed.matched_rules, ['nested_depth_locked']);

    const marker = path.join(home, 'routing-depth.txt');
    const fake = path.join(home, 'fake-codex-depth.mjs');
    fs.writeFileSync(
      fake,
      [
        "import fs from 'node:fs';",
        "if (process.argv.includes('--version')) {",
        "  process.stdout.write('codex-cli fake\\n');",
        '  process.exit(0);',
        '}',
        'fs.writeFileSync(',
        '  process.env.FAKE_DEPTH_FILE,',
        "  String(process.env.BRAID_ROUTING_DEPTH ?? 'missing')",
        ');',
        'process.stdout.write(',
        "  JSON.stringify({ type: 'thread.started', thread_id: 'depth-thread' }) + '\\n'",
        ');',
        "fs.readFileSync(0, 'utf8');",
        'process.stdout.write(',
        '  JSON.stringify({',
        "    type: 'item.completed',",
        "    item: { type: 'agent_message', text: 'Status: DONE' },",
        "  }) + '\\n'",
        ');',
        'process.stdout.write(',
        '  JSON.stringify({',
        "    type: 'turn.completed',",
        '    usage: { input_tokens: 1, output_tokens: 1 },',
        "  }) + '\\n'",
        ');',
      ].join('\n')
    );
    const send = runBraidInHome(['send', '--to', 'codex', '--prompt', 'depth probe', '--json'], {
      cwd: repo,
      home,
      env: {
        CODEX_BIN: fake,
        FAKE_DEPTH_FILE: marker,
        BRAID_ROUTING_DEPTH: '1',
      },
    });
    assert.equal(send.code, 0, send.stderr);
    const body = JSON.parse(send.stdout);
    const waited = runBraidInHome(['wait', body.job_id, '--timeout', '20s'], { cwd: repo, home });
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), '2');
    const state = JSON.parse(fs.readFileSync(stateFilePath(repo), 'utf8'));
    assert.equal(state.jobs.find((job) => job.id === body.job_id).routing_depth, 2);
  });
});

test('route --execute distinguishes empty tasks, policy, isolation and launch errors', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const routing = {
      mode: 'auto_safe',
      candidates: ['codex'],
      autoSafeScenarios: ['review'],
      maxAutoDelegatesPerSession: 1,
    };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ routing }));
    const opts = { cwd: repo, home, env: fakeEnv() };
    const execute = (...extra) => {
      const res = runBraidInHome(
        ['route', '--scenario', 'review', '--execute', '--json', '--session', 'retry', ...extra],
        opts
      );
      return { ...JSON.parse(res.stdout), code: res.code };
    };
    for (const args of [[], ['--prompt', '  ']]) {
      const empty = execute(...args);
      assert.equal(empty.code, 1);
      assert.equal(empty.reason, 'invalid_prompt');
      assert.match(empty.error, /--prompt/u);
    }
    assert.equal(fs.existsSync(path.join(home, 'routing-state.json')), false);
    const denied = execute('--prompt', 'audit', '--caller-host', 'codex');
    assert.equal(denied.reason, 'policy_denied');
    assert.equal(denied.dispatched, false);
    assert.equal(fs.existsSync(path.join(home, 'routing-state.json')), false);
    // An unborn repository cannot create an isolated worktree.
    const isolation = execute('--prompt', 'audit', '--worktree');
    assert.equal(isolation.code, 1);
    assert.equal(isolation.reason, 'isolation_failed');
    assert.equal(readRoutingStateFile(home).sessions.retry, undefined);
    const dir = workspaceTrajectoryDir(repo);
    fs.mkdirSync(dir, { recursive: true });
    const jobs = path.join(dir, 'jobs');
    fs.writeFileSync(jobs, 'simulate an unavailable jobs directory');
    const failed = execute('--prompt', 'audit', '--readonly');
    assert.equal(failed.code, 1);
    assert.equal(failed.reason, 'launch_failed');
    assert.equal(readRoutingStateFile(home).sessions.retry, undefined);
    fs.unlinkSync(jobs);
    for (const id of ['retry', 'another']) {
      const success = execute('--prompt', 'audit', '--session', id, '--readonly');
      assert.equal(success.dispatched, true, success.error);
      const waited = runBraidInHome(['wait', success.job_id, '--timeout', '20s'], opts);
      assert.equal(waited.code, 0, waited.stderr);
      assert.equal(success.job.caller_session_id, id);
      assert.equal(readRoutingStateFile(home).sessions[id].count, 1);
    }
    assert.equal(execute('--prompt', 'audit').reason, 'session_budget_exhausted');
  });
});

test('route shares budgets across CLI and MCP with explicit ID priority', async () => {
  await withTempWorkspaces(2, async ({ repos: [repo, other], home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          candidates: ['codex'],
          autoSafeScenarios: ['review'],
          maxAutoDelegatesPerSession: 1,
        },
      })
    );
    const baseEnv = mcpEnv(home);
    const consumed = runBraidInHome(
      [
        'route',
        '--scenario',
        'review',
        '--execute',
        '--json',
        '--session',
        'host',
        '--readonly',
        '--prompt',
        'audit',
      ],
      { cwd: other, home, env: baseEnv }
    );
    assert.equal(consumed.code, 0, consumed.stderr);
    const consumedBody = JSON.parse(consumed.stdout);
    assert.equal(consumedBody.dispatched, true, consumedBody.error);
    assert.equal(
      runBraidInHome(['wait', consumedBody.job_id, '--timeout', '20s'], {
        cwd: other,
        home,
        env: baseEnv,
      }).code,
      0
    );

    const callerEnv = { BRAID_CALLER_HOST: 'dsh', BRAID_CALLER_SESSION_ID: 'host' };
    const before = fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8');
    for (const session of [undefined, 'independent', '  ']) {
      const args = {
        cwd: repo,
        scenario: 'review',
        ...(session !== undefined ? { session } : {}),
      };
      const mcpRes = await callTool('braid', 'braid_route', args, {
        env: { ...baseEnv, ...callerEnv },
      });
      assert.equal(mcpRes.isError, false, mcpRes.content[0].text);
      const report = JSON.parse(mcpRes.content[0].text);
      const cli = runBraidInHome(
        ['route', '--json', '--scenario', 'review', ...(session ? ['--session', session] : [])],
        { cwd: repo, home, env: { ...fakeEnv(), ...callerEnv } }
      );
      assert.equal(cli.code, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout), report);
      assert.equal(report.session_budget.used, session?.trim() ? 0 : 1);
    }
    assert.equal(fs.readFileSync(path.join(home, 'routing-state.json'), 'utf8'), before);
    assert.equal(fs.existsSync(stateFilePath(repo)), false);
  });
});

test('route fails closed on zero session budget and honors caller session fallback', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const writeRouting = (maxAutoDelegatesPerSession) =>
      fs.writeFileSync(
        path.join(home, 'config.json'),
        JSON.stringify({
          routing: {
            mode: 'auto_safe',
            candidates: ['codex'],
            autoSafeScenarios: ['review'],
            maxAutoDelegatesPerSession,
          },
        })
      );
    writeRouting(0);
    const zeroCfgRun = runBraidInHome(
      ['route', '--scenario', 'review', '--json', '--prompt', 'audit'],
      { cwd: repo, home, env: fakeEnv() }
    );
    assert.equal(zeroCfgRun.code, 0, zeroCfgRun.stderr);
    const zeroCfgParsed = JSON.parse(zeroCfgRun.stdout);
    assert.equal(zeroCfgParsed.decision, 'suggest');
    assert.deepEqual(zeroCfgParsed.session_budget, { used: 0, limit: 0, remaining: 0 });
    assert.ok(zeroCfgParsed.matched_rules.includes('session_budget_exhausted'));

    writeRouting(1);
    const exec = runBraidInHome(
      [
        'route',
        '--scenario',
        'review',
        '--execute',
        '--json',
        '--session',
        'env-sess-1',
        '--readonly',
        '--prompt',
        'audit',
      ],
      { cwd: repo, home, env: fakeEnv() }
    );
    assert.equal(exec.code, 0, exec.stderr);
    const execBody = JSON.parse(exec.stdout);
    assert.equal(execBody.dispatched, true, execBody.error);
    assert.equal(
      runBraidInHome(['wait', execBody.job_id, '--timeout', '20s'], {
        cwd: repo,
        home,
        env: fakeEnv(),
      }).code,
      0
    );

    const run = runBraidInHome(['route', '--scenario', 'review', '--json', '--prompt', 'audit'], {
      cwd: repo,
      home,
      env: { ...fakeEnv(), BRAID_CALLER_SESSION_ID: 'env-sess-1' },
    });
    assert.equal(run.code, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.decision, 'suggest');
    assert.ok(parsed.matched_rules.includes('session_budget_exhausted'));
    assert.deepEqual(parsed.session_budget, { used: 1, limit: 1, remaining: 0 });
  });
});

test('route cooldown reports active cooldowns and reset clears state', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: {
          mode: 'auto_safe',
          autoSafeScenarios: ['review'],
          candidates: ['agy', 'codex'],
          cooldown: {
            enabled: true,
            failureThreshold: 2,
            windowMs: 60_000,
            durationMs: 300_000,
          },
        },
      })
    );
    for (let i = 0; i < 2; i += 1) {
      const sent = runBraidInHome(
        ['send', '--to', 'agy', '--readonly', '--json', '--prompt', `fail ${i}`],
        { cwd: repo, home, env: { ...fakeEnv(), FAKE_AGY_FAIL: '1' } }
      );
      assert.equal(sent.code, 0, sent.stderr);
      const jobId = JSON.parse(sent.stdout).job_id;
      const waited = runBraidInHome(['wait', jobId, '--timeout', '20s'], {
        cwd: repo,
        home,
        env: fakeEnv(),
      });
      assert.equal(waited.code, 3, waited.stdout);
    }

    const cooldownRun = runBraidInHome(['route', 'cooldown', '--json'], {
      cwd: repo,
      home,
      env: fakeEnv(),
    });
    assert.equal(cooldownRun.code, 0, cooldownRun.stderr);
    const cooldownReport = JSON.parse(cooldownRun.stdout);
    assert.equal(cooldownReport.cooldowns.length, 1);
    assert.equal(cooldownReport.cooldowns[0].target, 'agy');
    assert.equal(cooldownReport.cooldowns[0].model, 'gemini-4-hydrogen-medium');

    // Consuming a session through auto_safe dispatch records it in routing-state.
    const exec = runBraidInHome(
      [
        'route',
        '--scenario',
        'review',
        '--execute',
        '--json',
        '--session',
        'cli-session',
        '--readonly',
        '--prompt',
        'audit',
      ],
      { cwd: repo, home, env: fakeEnv() }
    );
    assert.equal(exec.code, 0, exec.stderr);
    const execBody = JSON.parse(exec.stdout);
    assert.equal(execBody.dispatched, true, execBody.error);
    assert.equal(
      runBraidInHome(['wait', execBody.job_id, '--timeout', '20s'], {
        cwd: repo,
        home,
        env: fakeEnv(),
      }).code,
      0
    );

    const reportRun = runBraidInHome(['route', 'cooldown', '--json'], {
      cwd: repo,
      home,
      env: fakeEnv(),
    });
    assert.equal(reportRun.code, 0, reportRun.stderr);
    const report = JSON.parse(reportRun.stdout);
    assert.equal(report.cooldowns.length, 1);
    assert.equal(report.sessions[0].session_key, 'cli-session');

    const resetRun = runBraidInHome(
      ['route', 'reset', '--target', 'agy', '--model', 'gemini-4-hydrogen-medium', '--json'],
      { cwd: repo, home, env: fakeEnv() }
    );
    assert.equal(resetRun.code, 0, resetRun.stderr);
    assert.equal(JSON.parse(resetRun.stdout).removed_cooldowns, 1);

    const resetAll = runBraidInHome(['route', 'reset', '--all', '--json'], {
      cwd: repo,
      home,
      env: fakeEnv(),
    });
    assert.equal(resetAll.code, 0, resetAll.stderr);
    assert.equal(JSON.parse(resetAll.stdout).sessions_reset, true);

    const afterRun = runBraidInHome(['route', 'cooldown', '--json'], {
      cwd: repo,
      home,
      env: fakeEnv(),
    });
    assert.equal(afterRun.code, 0, afterRun.stderr);
    const after = JSON.parse(afterRun.stdout);
    assert.deepEqual(after.cooldowns, []);
    assert.deepEqual(after.sessions, []);
  });
});

test('braid_route MCP stays read-only inside the schema budget', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        routing: { mode: 'auto_safe', candidates: ['codex'], autoSafeScenarios: ['review'] },
      })
    );
    const env = mcpEnv(home);
    const res = await callTool(
      'braid',
      'braid_route',
      { cwd: repo, scenario: 'review', prompt: 'audit routing' },
      { env }
    );
    assert.equal(res.isError, false, res.content[0].text);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.decision, 'auto_safe');
    assert.equal(payload.routing_depth, 0);
    assert.deepEqual(payload.session_budget, { used: 0, limit: 3, remaining: 3 });
    assert.equal(payload.dispatched, undefined);
    assert.equal(
      fs.existsSync(path.join(workspaceTrajectoryDir(repo), 'state.json')),
      false,
      'braid_route must never launch a job'
    );

    const tools = rpcSync('tools/list', {}, { env }).tools;
    const apps = appTools();
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    const appBytes = Buffer.byteLength(JSON.stringify(apps));
    assert.ok(bytes <= 7800, `tools schema ${bytes} bytes must stay <= 7800`);
    assert.ok(appBytes <= 7800, `appTools schema ${appBytes} bytes must stay <= 7800`);
    const route = tools.find((tool) => tool.name === 'braid_route');
    assert.ok(route);
    assert.equal(route.inputSchema.properties.execute, undefined);
    assert.equal(route.inputSchema.properties.session?.type, 'string');
    assert.equal(route.inputSchema.required.includes('session'), false);
  });
});
