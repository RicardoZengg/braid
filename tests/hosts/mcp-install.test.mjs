import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BRAID_BIN, FAKE_FILES, ROOT_DIR } from '../helpers/paths.mjs';
import { openMcpSession } from '../helpers/mcp.mjs';
import { loadState } from '../helpers/state.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';

const { agy: FAKE_AGY, codex: FAKE_CODEX } = FAKE_FILES;

test('dsh Cordis bundle registers braid-* skills and native braid_* tools', async () => {
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-skills-'));
  const savedCfgDir = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_CONFIG_DIR = tmpCfg;
  try {
    let registeredSkillProvider = null;
    const registeredDshTools = [];
    applyDshPlugin({
      inject(deps, fn) {
        if (deps[0] === 'skills') {
          fn({
            effect: (cb) => cb(),
            skills: { registerProvider: (factory) => (registeredSkillProvider = factory()) },
          });
        } else if (deps[0] === 'tools') {
          fn({
            get: () => null,
            tools: { register: (t) => registeredDshTools.push(t) },
          });
        }
      },
    });
    assert.ok(registeredSkillProvider);
    const dshSkills = await registeredSkillProvider.list();
    assert.ok(dshSkills.some((s) => s.name === 'braid-agy' && s.invocation.userInvocable === true));
    const grokCandidate = dshSkills.find(
      (s) => s.name === 'braid-grok' && s.invocation.userInvocable === true
    );
    assert.ok(grokCandidate);
    assert.ok(
      fs.existsSync(path.join(grokCandidate.resourceBase.path, 'references', 'live-search.md'))
    );
    const grokHydrated = await registeredSkillProvider.get(grokCandidate);
    assert.ok(grokHydrated.content.includes('/references/live-search.md'));
    assert.equal(
      dshSkills.some((s) => s.name === 'braid-flow'),
      false
    );
    assert.ok(
      dshSkills.some((s) => s.name === 'braid-jobs' && s.invocation.userInvocable === false)
    );
    assert.ok(registeredDshTools.some((t) => t.name === 'braid_send'));
    assert.ok(registeredDshTools.some((t) => t.name === 'braid_wait'));
    assert.ok(registeredDshTools.some((t) => t.name === 'braid_flow'));
  } finally {
    if (savedCfgDir === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = savedCfgDir;
    fs.rmSync(tmpCfg, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('stdio MCP server handles initialize, tools/list, braid_send, and braid_wait', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-mcp-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: repo });

  const mcp = openMcpSession({
    ...process.env,
    AGY_BIN: FAKE_AGY,
    CODEX_BIN: FAKE_CODEX,
    BRAID_HOME: `${repo}-cfg`,
    BRAID_CONFIG_DIR: `${repo}-cfg`,
    BRAID_CALLER_HOST: '',
    BRAID_CALLER_SESSION_ID: '',
    BRAID_CALLER_SESSION_TITLE: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
  });
  const { rpc } = mcp;

  const readBoard = () => {
    const prevHome = process.env.BRAID_HOME;
    const prevCfg = process.env.BRAID_CONFIG_DIR;
    process.env.BRAID_HOME = `${repo}-cfg`;
    process.env.BRAID_CONFIG_DIR = `${repo}-cfg`;
    try {
      return { jobs: loadState(repo).jobs };
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.BRAID_CONFIG_DIR;
      else process.env.BRAID_CONFIG_DIR = prevCfg;
    }
  };

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'generic-mcp-client', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'braid');

    const list = await rpc('tools/list', {});
    const sendTool = list.result.tools.find((t) => t.name === 'braid_send');
    assert.ok(sendTool);
    const waitTool = list.result.tools.find((t) => t.name === 'braid_wait');
    assert.ok(waitTool);
    assert.equal(waitTool.inputSchema.properties.ids.type, 'array');
    assert.deepEqual(waitTool.inputSchema.required, ['cwd']);
    const effortEnum = sendTool.inputSchema.properties.effort.enum;
    assert.ok(effortEnum.includes('off'), 'dsh effort "off" must pass the MCP schema');
    assert.ok(effortEnum.includes('minimal'), 'grok effort "minimal" must pass the MCP schema');
    assert.equal(sendTool.inputSchema.properties.caller_session.type, 'string');
    assert.equal(sendTool.inputSchema.properties.caller_title.type, 'string');
    assert.ok(list.result.tools.some((t) => t.name === 'braid_flow'));

    const sendCall = await rpc('tools/call', {
      name: 'braid_send',
      arguments: {
        cwd: repo,
        to: 'agy',
        readonly: true,
        prompt: 'Verify MCP delegation path',
      },
    });
    assert.equal(sendCall.result.isError, false, JSON.stringify(sendCall));
    const sendInfo = JSON.parse(sendCall.result.content[0].text);
    assert.match(sendInfo.job_id, /^agy-/);

    const waitCall = await rpc('tools/call', {
      name: 'braid_wait',
      arguments: {
        cwd: repo,
        id: sendInfo.job_id,
        timeout: '10s',
      },
    });
    assert.equal(waitCall.result.isError, false);
    assert.match(waitCall.result.content[0].text, /exit_code=0 status=done/);
    assert.match(waitCall.result.content[0].text, /Verify MCP delegation path/);

    const sendCall2 = await rpc('tools/call', {
      name: 'braid_send',
      arguments: { cwd: repo, to: 'codex', readonly: true, prompt: 'Verify MCP batch wait' },
    });
    const sendInfo2 = JSON.parse(sendCall2.result.content[0].text);
    const batchWait = await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, ids: [sendInfo.job_id, sendInfo2.job_id], timeout: '10s' },
    });
    assert.equal(batchWait.result.isError, false);
    assert.match(batchWait.result.content[0].text, /exit_code=0 status=done/);
    assert.match(batchWait.result.content[0].text, /Verify MCP delegation path/);
    assert.match(batchWait.result.content[0].text, /Verify MCP batch wait/);

    const emptyBatch = await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, ids: [], timeout: '5s' },
    });
    assert.equal(emptyBatch.result.isError, true);

    const attributedSend = await rpc('tools/call', {
      name: 'braid_send',
      arguments: {
        cwd: repo,
        to: 'codex',
        readonly: true,
        prompt: 'Non-Apps caller attribution',
        caller_session: 'parent-mcp-1',
        caller_title: 'Parent MCP One',
      },
    });
    assert.equal(attributedSend.result.isError, false, JSON.stringify(attributedSend));
    const attributed = JSON.parse(attributedSend.result.content[0].text);
    await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, id: attributed.job_id, timeout: '10s' },
    });
    const attributedJob = readBoard().jobs.find((job) => job.id === attributed.job_id);
    assert.ok(attributedJob, 'attributed job must be recorded');
    assert.equal(attributedJob.caller_session_id, 'parent-mcp-1');
    assert.equal(attributedJob.caller_session_title, 'Parent MCP One');

    const continued = await rpc('tools/call', {
      name: 'braid_continue',
      arguments: {
        cwd: repo,
        id: attributed.job_id,
        prompt: 'Continue with attribution',
        caller_session: 'parent-mcp-2',
        caller_title: 'Parent MCP Two',
      },
    });
    assert.equal(continued.result.isError, false, JSON.stringify(continued));
    const continuedInfo = JSON.parse(continued.result.content[0].text);
    await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, id: continuedInfo.job_id, timeout: '10s' },
    });
    const continuedJob = readBoard().jobs.find((job) => job.id === continuedInfo.job_id);
    assert.ok(continuedJob, 'continued job must be recorded');
    assert.equal(continuedJob.caller_session_id, 'parent-mcp-2');
    assert.equal(continuedJob.caller_session_title, 'Parent MCP Two');

    for (const [callerSession, callerTitle] of [
      ['../etc', 'bad title one'],
      ['bad/session', 'bad title two'],
      ['x'.repeat(161), 'bad title three'],
    ]) {
      const invalid = await rpc('tools/call', {
        name: 'braid_send',
        arguments: {
          cwd: repo,
          to: 'codex',
          readonly: true,
          prompt: 'Invalid caller session must be ignored',
          caller_session: callerSession,
          caller_title: callerTitle,
        },
      });
      assert.equal(invalid.result.isError, false, JSON.stringify(invalid));
      const invalidInfo = JSON.parse(invalid.result.content[0].text);
      await rpc('tools/call', {
        name: 'braid_wait',
        arguments: { cwd: repo, id: invalidInfo.job_id, timeout: '10s' },
      });
      const invalidJob = readBoard().jobs.find((job) => job.id === invalidInfo.job_id);
      assert.ok(invalidJob, 'invalid-id job must be recorded');
      assert.equal(invalidJob.caller_session_id, null);
      assert.equal(invalidJob.caller_session_title, callerTitle);
    }

    const sanitizedTitle = await rpc('tools/call', {
      name: 'braid_send',
      arguments: {
        cwd: repo,
        to: 'codex',
        readonly: true,
        prompt: 'Sanitized caller title',
        caller_session: 'parent-mcp-3',
        caller_title: '  Parent\nMCP\u0000Three  ',
      },
    });
    const sanitizedInfo = JSON.parse(sanitizedTitle.result.content[0].text);
    await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, id: sanitizedInfo.job_id, timeout: '10s' },
    });
    const sanitizedJob = readBoard().jobs.find((job) => job.id === sanitizedInfo.job_id);
    assert.equal(sanitizedJob.caller_session_id, 'parent-mcp-3');
    assert.equal(sanitizedJob.caller_session_title, 'Parent MCP Three');

    const restartCall = await rpc('tools/call', {
      name: 'braid_restart',
      arguments: { cwd: repo, id: attributed.job_id },
    });
    assert.equal(restartCall.result.isError, false, JSON.stringify(restartCall));
    const restarted = JSON.parse(restartCall.result.content[0].text);
    assert.ok(restarted.job_id);
    assert.equal(restarted.restarted_from, attributed.job_id);
    assert.equal(restarted.target, 'codex');
    assert.equal(restarted.status, 'running');
    assert.equal(restarted.readonly, true);
    assert.equal(typeof restarted.permissions, 'string');
    assert.ok('model' in restarted && 'effort' in restarted);
    await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, id: restarted.job_id, timeout: '10s' },
    });

    const cliRestart = spawnSync(
      process.execPath,
      [BRAID_BIN, 'restart', sendInfo2.job_id, '--json'],
      {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          BRAID_HOME: `${repo}-cfg`,
          BRAID_CONFIG_DIR: `${repo}-cfg`,
          CODEX_BIN: FAKE_CODEX,
          AGY_BIN: FAKE_AGY,
          BRAID_CALLER_HOST: '',
          BRAID_CALLER_SESSION_ID: '',
          BRAID_CALLER_SESSION_TITLE: '',
          ANTIGRAVITY_CONVERSATION_ID: '',
        },
      }
    );
    assert.equal(cliRestart.status, 0, cliRestart.stderr);
    const cliPayload = JSON.parse(cliRestart.stdout);
    assert.deepEqual(Object.keys(restarted).sort(), Object.keys(cliPayload).sort());
    await rpc('tools/call', {
      name: 'braid_wait',
      arguments: { cwd: repo, id: cliPayload.job_id, timeout: '10s' },
    });
  } finally {
    await mcp.close();
    const rmOpts = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };
    try {
      fs.rmSync(repo, rmOpts);
    } catch {}
    try {
      fs.rmSync(`${repo}-cfg`, rmOpts);
    } catch {}
  }
});

test('Grok Build plugin manifests expose valid catalog source and braid stdio MCP', () => {
  const pkgRoot = ROOT_DIR;
  const plugin = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'plugin.json'), 'utf8')
  );
  const market = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'marketplace.json'), 'utf8')
  );
  assert.equal(plugin.name, 'braid');
  assert.equal(plugin.mcpServers?.braid?.command, 'node');
  assert.deepEqual(plugin.mcpServers?.braid?.args, ['${GROK_PLUGIN_ROOT}/bin/braid.mjs', 'mcp']);
  assert.equal(market.name, 'braid');
  const entry = market.plugins?.[0];
  assert.equal(entry?.name, 'braid');
  // Grok's MarketplaceRelativePath::parse strips leading `./` and rejects an empty relative path.
  assert.notEqual(typeof entry?.source, 'string');
  assert.deepEqual(entry?.source, {
    source: 'url',
    url: 'https://github.com/RicardoZengg/braid.git',
  });
  assert.ok(fs.existsSync(path.join(pkgRoot, 'skills', 'grok', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(pkgRoot, 'skills', 'grok', 'references', 'live-search.md')));
});
