import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkTargetCliContract } from '../../src/contract-check.mjs';
import { claudeDriver, resolveClaudeModelAndEffort } from '../../src/drivers/claude.mjs';
import { codexDriver } from '../../src/drivers/codex.mjs';
import { dshDriver, resolveDshModelAndEffort } from '../../src/drivers/dsh.mjs';
import { extractDshAgentDefaultModelFromText } from '../../src/drivers/dsh-protocol.mjs';
import { listActiveTargetIds } from '../../src/drivers/index.mjs';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { rmTree } from '../helpers/windows.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX, claude: FAKE_CLAUDE, dsh: FAKE_DSH } = FAKE_FILES;

test('active target registry exposes full 5-harness quintet', () => {
  assert.deepEqual(listActiveTargetIds(), ['agy', 'codex', 'claude', 'dsh', 'grok']);
});

test('claude model/effort resolution and 4-quadrant permission/readonly flags', () => {
  const emptyCfg = { defaults: {}, mappings: {} };
  assert.deepEqual(resolveClaudeModelAndEffort({ kind: 'send', config: emptyCfg }), {
    model: 'sonnet',
    effort: 'high',
  });
  assert.deepEqual(resolveClaudeModelAndEffort({ kind: 'ask', config: emptyCfg }), {
    model: 'sonnet',
    effort: 'low',
  });
  assert.deepEqual(
    resolveClaudeModelAndEffort({ kind: 'send', model: 'opus', effort: 'max', config: emptyCfg }),
    {
      model: 'opus',
      effort: 'max',
    }
  );
  assert.deepEqual(
    resolveClaudeModelAndEffort({ kind: 'send', model: 'opus5.5', config: emptyCfg }),
    {
      model: 'opus',
      effort: 'high',
    }
  );
  assert.deepEqual(
    resolveClaudeModelAndEffort({
      kind: 'send',
      model: 'inherit',
      effort: 'inherit',
      config: emptyCfg,
    }),
    {
      model: null,
      effort: null,
    }
  );

  // 1. unrestricted + writable
  const rwUnres = claudeDriver.buildInvocation({
    kind: 'send',
    prompt: 'fix auth',
    model: 'sonnet',
    effort: 'high',
    workspace: '/repo',
    readonly: false,
  });
  assert.ok(rwUnres.args.includes('--output-format'));
  assert.equal(rwUnres.args[rwUnres.args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(rwUnres.args.includes('--verbose'));
  assert.ok(rwUnres.args.includes('--dangerously-skip-permissions'));
  assert.ok(!rwUnres.args.includes('--disallowed-tools'));
  assert.equal(rwUnres.stdinText, 'fix auth');

  // 2. unrestricted + readonly
  const roUnres = claudeDriver.buildInvocation({
    kind: 'send',
    prompt: 'review auth',
    model: 'sonnet',
    effort: 'high',
    workspace: '/repo',
    readonly: true,
    conversationId: 'sess-123',
  });
  assert.ok(roUnres.args.includes('--dangerously-skip-permissions'));
  assert.equal(
    roUnres.args[roUnres.args.indexOf('--disallowed-tools') + 1],
    'Edit,Write,NotebookEdit'
  );
  assert.equal(roUnres.args[roUnres.args.indexOf('--resume') + 1], 'sess-123');

  // 3. restricted + writable
  const rwRes = claudeDriver.buildInvocation({
    kind: 'send',
    prompt: 'apply edit safely',
    model: 'sonnet',
    effort: 'medium',
    workspace: '/repo',
    readonly: false,
    permissions: 'restricted',
  });
  assert.ok(!rwRes.args.includes('--dangerously-skip-permissions'));
  assert.equal(rwRes.args[rwRes.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(rwRes.args[rwRes.args.indexOf('--permission-prompts') + 1], 'none');

  // 4. restricted + readonly / ask
  const askRes = claudeDriver.buildInvocation({
    kind: 'ask',
    prompt: 'ping',
    model: 'sonnet',
    effort: 'low',
    workspace: '/repo',
    permissions: 'restricted',
  });
  assert.ok(askRes.args.includes('--restricted'));
  assert.ok(askRes.args.includes('--no-session-persistence'));
  assert.equal(askRes.args[askRes.args.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(askRes.args[askRes.args.indexOf('--output-format') + 1], 'json');
});

test('claude stream session projects tool_use, touched_files, tool_result, and result', () => {
  let seenSession = null;
  const session = claudeDriver.createStreamSession({
    onConversation: (id) => {
      seenSession = id;
    },
  });

  session.acceptEvent({ type: 'system', subtype: 'init', session_id: 'claude-s1' });
  assert.equal(seenSession, 'claude-s1');

  session.acceptEvent({
    type: 'assistant',
    session_id: 'claude-s1',
    message: {
      content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: 'src/app.mjs' } }],
    },
  });
  assert.equal(session.snapshot().phase, 'editing');
  assert.deepEqual(session.snapshot().touched_files, ['src/app.mjs']);

  session.acceptEvent({
    type: 'user',
    session_id: 'claude-s1',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'updated', is_error: false }],
    },
  });
  session.acceptEvent({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'claude-s1',
    result: 'Status: DONE\nUpdated src/app.mjs.',
    usage: { input_tokens: 42, output_tokens: 15 },
    total_cost_usd: 0.01,
  });

  const fin = session.finalize(0);
  assert.equal(fin.streamFailure, null);
  assert.equal(fin.payload.conversation_id, 'claude-s1');
  assert.equal(fin.payload.response, 'Status: DONE\nUpdated src/app.mjs.');
  assert.equal(fin.native.subtype, 'success');
});

test('dsh step_end usage is cumulative while the live watermark stays on the latest step', () => {
  const session = dshDriver.createStreamSession();
  session.acceptEvent({
    type: 'status',
    phase: 'step_end',
    step: 1,
    usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 100, totalTokens: 10100 },
  });
  assert.deepEqual(session.snapshot().usage, {
    input_tokens: 1000,
    output_tokens: 100,
    cached_tokens: 9000,
  });
  session.acceptEvent({
    type: 'status',
    phase: 'step_end',
    step: 2,
    usage: { inputTokens: 500, cacheReadTokens: 9500, outputTokens: 50, totalTokens: 10050 },
  });
  assert.deepEqual(session.snapshot().usage, {
    input_tokens: 500,
    output_tokens: 50,
    cached_tokens: 9500,
  });
  session.acceptEvent({ type: 'final', text: 'done' });
  const fin = session.finalize(0);
  assert.deepEqual(fin.payload.usage, {
    input_tokens: 1500,
    cached_tokens: 18500,
    output_tokens: 150,
    total_tokens: 20150,
    steps: 2,
    context_usage: { input_tokens: 500, cached_tokens: 9500, output_tokens: 50 },
  });
});

test('claude assistant usage feeds context_usage and modelUsage supplies the window limit', () => {
  const session = claudeDriver.createStreamSession();
  session.acceptEvent({
    type: 'assistant',
    message: {
      content: [{ type: 'text', text: 'Step one.' }],
      usage: {
        input_tokens: 120_000,
        cache_read_input_tokens: 40_000,
        cache_creation_input_tokens: 0,
        output_tokens: 10,
      },
    },
  });
  session.acceptEvent({
    type: 'assistant',
    message: {
      content: [{ type: 'text', text: 'Step two.' }],
      usage: {
        input_tokens: 500,
        cache_read_input_tokens: 9_000,
        cache_creation_input_tokens: 100,
        output_tokens: 20,
      },
    },
  });
  session.acceptEvent({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'claude-official',
    result: 'Status: DONE',
    usage: { input_tokens: 1_200, output_tokens: 30 },
    total_cost_usd: 0.01,
    modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200_000 } },
  });
  const fin = session.finalize(0);
  assert.equal(fin.native.total_cost_usd, 0.01);
  assert.deepEqual(fin.payload.usage.context_usage, {
    input_tokens: 500,
    cache_read_input_tokens: 9_000,
    cache_creation_input_tokens: 100,
    output_tokens: 20,
  });
  assert.equal(fin.payload.usage.context_window_limit, 200_000);
  assert.equal(fin.payload.usage.input_tokens, 1_200);
});

test('07-4: only new running tool keys advance the internal start revision', () => {
  for (const [driver, start, result, terminal] of [
    [
      dshDriver,
      (id) => ({ type: 'tool_call', id, name: 'shell' }),
      (id) => ({ type: 'tool_result', id, output: 'ok' }),
      { type: 'final', text: 'done' },
    ],
    [
      codexDriver,
      (id) => ({ type: 'item.started', item: { id, type: 'command_execution' } }),
      (id) => ({ type: 'item.completed', item: { id, type: 'command_execution' } }),
      { type: 'turn.completed' },
    ],
  ]) {
    const session = driver.createStreamSession({});
    assert.equal(session.acceptEvent(result('result-only')), false);
    assert.equal(session.snapshot().total_tool_calls, 1);
    assert.equal(session.toolStartRevision(), 0);
    for (const event of [start('a'), start('a'), result('a')]) {
      assert.equal(session.acceptEvent(event), false);
      assert.equal(session.toolStartRevision(), 1);
    }
    for (let n = 0; n < 6; n++) session.acceptEvent(start(String(n)));
    session.acceptEvent(start('a'));
    assert.equal(session.toolStartRevision(), 7);
    assert.equal(session.acceptEvent(terminal), true);
    assert.equal(session.isTurnCompleted(), true);
    assert.equal(session.toolStartRevision(), 7);
    assert.equal('toolStartRevision' in session.snapshot(), false);
  }
});

test('claude and dsh tool results reuse the call input, so long paths never fake a loop', () => {
  const longPath = `src/${'nested/'.repeat(30)}Service.java`;
  const claude = claudeDriver.createStreamSession();
  const dsh = dshDriver.createStreamSession();
  for (let i = 0; i < 4; i += 1) {
    claude.acceptEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: `tu${i}`,
            name: 'Read',
            input: { file_path: longPath, offset: i * 400 + 1 },
          },
        ],
      },
    });
    claude.acceptEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: 'ok' }] },
    });
    dsh.acceptEvent({
      type: 'tool_call',
      id: `c${i}`,
      name: 'read_file',
      input: { path: longPath, offset: i * 400 + 1 },
    });
    dsh.acceptEvent({ type: 'tool_result', id: `c${i}`, name: 'read_file', output: 'ok' });
  }
  assert.equal(claude.snapshot().stuck_notice, null, 'four claude pages are not a loop');
  assert.equal(dsh.snapshot().stuck_notice, null, 'four dsh pages are not a loop');
});

test('dsh model/effort resolution, out-of-tree --patch overlay, and stream projection', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-unit-'));
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = tmpHome;
  try {
    const emptyCfg = { defaults: {}, mappings: {} };
    assert.deepEqual(resolveDshModelAndEffort({ kind: 'send', config: emptyCfg }), {
      model: null,
      effort: null,
    });
    assert.deepEqual(
      resolveDshModelAndEffort({ kind: 'send', model: 'pro', effort: 'xhigh', config: emptyCfg }),
      {
        model: 'deepseek-v4-pro',
        effort: 'max',
      }
    );
    assert.deepEqual(
      resolveDshModelAndEffort({ kind: 'send', model: 'v4.1-flash', config: emptyCfg }),
      {
        model: 'deepseek-flash',
        effort: null,
      }
    );
    assert.deepEqual(resolveDshModelAndEffort({ kind: 'send', model: 'chat', config: emptyCfg }), {
      model: 'chat',
      effort: null,
    });

    // Default inherit still isolates headless sessions under BRAID_HOME without touching model
    const invInherit = dshDriver.buildInvocation({
      kind: 'send',
      prompt: 'check tests',
      model: null,
      effort: null,
      workspace: '/repo',
      readonly: false,
    });
    const inheritPatchIdx = invInherit.args.indexOf('--patch');
    assert.ok(inheritPatchIdx > 0 && inheritPatchIdx < invInherit.args.indexOf('--json'));
    const inheritPatch = JSON.parse(fs.readFileSync(invInherit.args[inheritPatchIdx + 1], 'utf8'));
    assert.deepEqual(
      inheritPatch.map((entry) => entry.id),
      ['session-persistence-jsonl', 'storage-json']
    );
    assert.equal(inheritPatch[0].config.root, path.join(tmpHome, 'dsh-sessions', 'sessions'));
    assert.equal(inheritPatch[1].config.root, path.join(tmpHome, 'dsh-sessions', 'storages'));
    assert.equal(
      invInherit.args[invInherit.args.indexOf('--permission-mode') + 1],
      'danger-full-access'
    );
    assert.equal(invInherit.args.at(-1), '-');
    assert.equal(invInherit.stdinText, 'check tests');

    // Opt-out via BRAID_DSH_ISOLATE_SESSIONS=0 omits --patch completely for inherit
    process.env.BRAID_DSH_ISOLATE_SESSIONS = '0';
    try {
      const invUnisolated = dshDriver.buildInvocation({
        kind: 'send',
        prompt: 'check tests',
        model: null,
        effort: null,
        workspace: '/repo',
        readonly: false,
      });
      assert.ok(!invUnisolated.args.includes('--patch'));
      assert.deepEqual(invUnisolated.args.slice(0, 3), ['--profile', 'headless', '--json']);
    } finally {
      delete process.env.BRAID_DSH_ISOLATE_SESSIONS;
    }

    // Explicit model/effort generates out-of-tree patch BEFORE --json
    const invPatched = dshDriver.buildInvocation({
      kind: 'send',
      prompt: 'deep fix',
      model: 'deepseek-v4-pro',
      effort: 'max',
      workspace: '/repo',
      readonly: true,
      permissions: 'restricted',
      conversationId: 'dsh-s9',
    });
    const patchIdx = invPatched.args.indexOf('--patch');
    const jsonIdx = invPatched.args.indexOf('--json');
    assert.ok(patchIdx > 0 && patchIdx < jsonIdx, '--patch launcher flag must precede --json');
    const patchFile = invPatched.args[patchIdx + 1];
    assert.ok(patchFile.startsWith(tmpHome), 'patch file must live out-of-tree under BRAID_HOME');
    const patchJson = JSON.parse(fs.readFileSync(patchFile, 'utf8'));
    assert.deepEqual(patchJson, [
      {
        id: 'session-persistence-jsonl',
        config: { root: path.join(tmpHome, 'dsh-sessions', 'sessions') },
      },
      {
        id: 'storage-json',
        config: { root: path.join(tmpHome, 'dsh-sessions', 'storages') },
      },
      {
        id: 'agent-default-model',
        config: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
      },
    ]);
    assert.equal(invPatched.args[invPatched.args.indexOf('--permission-mode') + 1], 'read-only');
    assert.equal(invPatched.args[invPatched.args.indexOf('--session-id') + 1], 'dsh-s9');
    assert.equal(invPatched.args.at(-1), '-');
    assert.equal(invPatched.stdinText, 'deep fix');

    // Stream projection
    let seenSession = null;
    const sess = dshDriver.createStreamSession({ onConversation: (id) => (seenSession = id) });
    sess.acceptEvent({ type: 'session', sessionId: 'dsh-s9' });
    sess.acceptEvent({ type: 'tool_call', id: 'c1', name: 'write_file', input: { path: 'a.txt' } });
    sess.acceptEvent({ type: 'tool_result', id: 'c1', name: 'write_file', output: 'ok' });
    sess.acceptEvent({ type: 'text', delta: 'Part 1 ' });
    sess.acceptEvent({ type: 'text', delta: 'Part 2' });
    sess.acceptEvent({ type: 'final', sessionId: 'dsh-s9', text: 'Part 1 Part 2' });
    assert.equal(seenSession, 'dsh-s9');
    assert.deepEqual(sess.snapshot().touched_files, ['a.txt']);
    assert.equal(sess.finalize(0).payload.response, 'Part 1 Part 2');
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    rmTree(tmpHome);
  }
});

test('dsh inherit + --effort preserves DSH_HOME model without deepseek-flash fallback', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-inherit-'));
  const tmpDsh = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-home-'));
  const prevHome = process.env.BRAID_HOME;
  const prevDshHome = process.env.DSH_HOME;
  const prevDshBin = process.env.DSH_BIN;
  process.env.BRAID_HOME = tmpHome;
  process.env.DSH_HOME = tmpDsh;
  process.env.DSH_BIN = FAKE_DSH;
  try {
    assert.throws(
      () =>
        dshDriver.buildInvocation({
          kind: 'send',
          prompt: 'hi',
          model: null,
          effort: 'high',
          workspace: '/repo',
        }),
      /cannot apply --effort "high" for dsh when model is "inherit"/
    );

    fs.mkdirSync(path.join(tmpDsh, 'profiles', 'headless'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDsh, 'profiles', 'headless', 'cordis.patch.yml'),
      `- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n` +
        `  config:\n    provider: custom-prov\n    model: deepseek-v4-pro\n`
    );
    const invProfile = dshDriver.buildInvocation({
      kind: 'send',
      prompt: 'hi',
      model: null,
      effort: 'high',
      workspace: '/repo',
    });
    const pIdx1 = invProfile.args.indexOf('--patch');
    const patch1 = JSON.parse(fs.readFileSync(invProfile.args[pIdx1 + 1], 'utf8'));
    assert.deepEqual(
      patch1.find((entry) => entry.id === 'agent-default-model'),
      {
        id: 'agent-default-model',
        config: { provider: 'custom-prov', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
      }
    );

    fs.writeFileSync(
      path.join(tmpDsh, 'cordis.patch.yml'),
      JSON.stringify([
        {
          id: 'agent-default-model',
          config: { provider: 'home-prov', model: 'home-model' },
        },
      ])
    );
    const invHome = dshDriver.buildInvocation({
      kind: 'send',
      prompt: 'hi',
      model: null,
      effort: 'max',
      workspace: '/repo',
    });
    const pIdx2 = invHome.args.indexOf('--patch');
    const patch2 = JSON.parse(fs.readFileSync(invHome.args[pIdx2 + 1], 'utf8'));
    assert.deepEqual(
      patch2.find((entry) => entry.id === 'agent-default-model'),
      {
        id: 'agent-default-model',
        config: { provider: 'home-prov', model: 'home-model', reasoningEffort: 'max' },
      }
    );

    // Resuming a pre-isolation legacy session stored in DSH_HOME preserves legacy storage
    fs.mkdirSync(path.join(tmpDsh, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(tmpDsh, 'sessions', 'legacy-sess-1.jsonl'), '{}\n');
    const invLegacyResume = dshDriver.buildInvocation({
      kind: 'send',
      prompt: 'continue',
      model: null,
      effort: null,
      workspace: '/repo',
      conversationId: 'legacy-sess-1',
    });
    assert.ok(!invLegacyResume.args.includes('--patch'));

    assert.deepEqual(
      extractDshAgentDefaultModelFromText(
        '- id: other\n  config:\n    foo: bar\n' +
          '- id: agent-default-model\n  config:\n    provider: "p1"\n    model: \'m1\' # comment\n'
      ),
      { provider: 'p1', model: 'm1' }
    );
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    if (prevDshBin === undefined) delete process.env.DSH_BIN;
    else process.env.DSH_BIN = prevDshBin;
    rmTree(tmpHome);
    rmTree(tmpDsh);
  }
});

test('zero-token CLI contract checker validates all 4 fakes and detects flag drift', () => {
  for (const [id, bin] of [
    ['agy', FAKE_AGY],
    ['codex', FAKE_CODEX],
    ['claude', FAKE_CLAUDE],
    ['dsh', FAKE_DSH],
  ]) {
    const res = checkTargetCliContract(id, bin);
    assert.equal(res.ok, true, `${id} contract check failed: ${JSON.stringify(res)}`);
    assert.ok(res.verified_flags >= 5);
  }

  // Simulate upstream CLI dropping `--verbose` and `--permission-prompts`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-drift-'));
  try {
    const driftedClaude = path.join(tmpDir, 'drifted-claude.mjs');
    fs.writeFileSync(
      driftedClaude,
      `#!/usr/bin/env node\nprocess.stdout.write('--print --output-format --model\\n');\n`
    );
    const driftRes = checkTargetCliContract('claude', driftedClaude);
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.error, null);
    assert.ok(driftRes.missing_flags.some((f) => f.includes('--verbose')));
    assert.ok(driftRes.missing_flags.some((f) => f.includes('--permission-prompts')));

    // Non-zero probe exit with stderr must surface the real failure rather than flag drift.
    const failingCodex = path.join(tmpDir, 'failing-codex.mjs');
    fs.writeFileSync(
      failingCodex,
      [
        '#!/usr/bin/env node',
        'process.stderr.write("env: \'node\': No such file or directory\\n");',
        'process.exit(127);',
      ].join('\n') + '\n'
    );
    const failRes = checkTargetCliContract('codex', failingCodex);
    assert.equal(failRes.ok, false);
    assert.deepEqual(failRes.missing_flags, []);
    assert.match(failRes.error, /probe `codex exec --help` failed: exit 127/);
    assert.match(failRes.error, /env: 'node': No such file or directory/);

    // Help written to stderr with exit code 0 still succeeds.
    const stderrHelpAgy = path.join(tmpDir, 'stderr-agy.mjs');
    const agyFlags = [
      '--print',
      '--model',
      '--output-format',
      '--print-timeout',
      '--add-dir',
      '--conversation',
      '--mode',
      '--dangerously-skip-permissions',
      '--sandbox',
    ].join(' ');
    fs.writeFileSync(
      stderrHelpAgy,
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(agyFlags + '\n')});\n`
    );
    const stderrRes = checkTargetCliContract('agy', stderrHelpAgy);
    assert.equal(stderrRes.ok, true, JSON.stringify(stderrRes));
  } finally {
    rmTree(tmpDir);
  }
});
