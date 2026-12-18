import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  durationToMs,
  JOB_EXIT_CODES,
  main,
  parseCliArgs,
  repoRoot,
  workspaceStateDir,
} from '../../src/cli.mjs';
import { installForAgyHost, installForCodexHost } from '../../src/installer.mjs';
import { TARGET_MODEL_SHORTCUTS } from '../../src/config.mjs';
import { listWorkspaceBoard } from '../../src/sidebar-state.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { BRAID_BIN, FAKE_FILES, MCP_SERVER } from '../helpers/paths.mjs';
import { openMcpSession, checkCodexViews } from '../helpers/mcp.mjs';

const {
  agy: FAKE_AGY,
  codex: FAKE_CODEX,
  claude: FAKE_CLAUDE,
  dsh: FAKE_DSH,
  grok: FAKE_GROK,
} = FAKE_FILES;

function assertVerbatimSkillContract(skillText, targetId) {
  const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(skillText);
  assert.ok(frontmatterMatch, `${targetId} SKILL.md must include YAML frontmatter`);
  const descLine = frontmatterMatch[1].split('\n').find((line) => line.startsWith('description:'));
  assert.ok(descLine, `${targetId} frontmatter must include description`);
  for (const shortcut of TARGET_MODEL_SHORTCUTS[targetId]) {
    assert.ok(
      descLine.includes(shortcut),
      `${targetId} frontmatter description must include shortcut "${shortcut}"`
    );
    assert.ok(
      skillText.includes(`\`${shortcut}\``),
      `${targetId} skill body must list shortcut "${shortcut}"`
    );
  }
  assert.match(skillText, /verbatim/i);
  assert.match(skillText, /Never guess or expand version numbers/i);
  assert.match(skillText, /append effort suffixes/i);
  assert.doesNotMatch(
    skillText,
    /gpt-6\.2-|gpt-6\.1-|gpt-6-|gpt-5\.3-codex-spark|gemini-3\.8-|gemini-4-|claude-opus-5-5|claude-sonnet-5-5|Opus 5\.5|Sonnet 5\.5|deepseek-flash|deepseek-v4-pro|deepseek-chat|deepseek-reasoner|grok-4\./
  );
}

function assertReferenceExclusive(skillsRoot, prefix, relPath, ownerId, patterns, rejectRe) {
  for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok']) {
    const refPath = path.join(skillsRoot, `${prefix}${id}`, 'references', relPath);
    assert.equal(fs.existsSync(refPath), id === ownerId);
  }
  const ref = fs.readFileSync(
    path.join(skillsRoot, `${prefix}${ownerId}`, 'references', relPath),
    'utf8'
  );
  for (const re of patterns) assert.match(ref, re);
  if (rejectRe) assert.doesNotMatch(ref, rejectRe);
}

function assertRenderedCodexSkills(codexPkgRoot) {
  const skillsRoot = path.join(codexPkgRoot, 'skills');
  for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok']) {
    assertVerbatimSkillContract(fs.readFileSync(path.join(skillsRoot, id, 'SKILL.md'), 'utf8'), id);
  }
  const agySkill = fs.readFileSync(path.join(skillsRoot, 'agy', 'SKILL.md'), 'utf8');
  assert.match(agySkill, /<skill-dir>\/\.\.\/\.\.\/bin\/braid\.mjs/);
  assert.match(agySkill, /Batch vs\. separate `braid_wait`/);
  assert.match(
    fs.readFileSync(path.join(skillsRoot, 'grok', 'SKILL.md'), 'utf8'),
    /references\/live-search\.md/
  );
  assertReferenceExclusive(skillsRoot, '', 'draw.md', 'codex', [
    /\$imagegen/,
    /braid_send/,
    /braid_continue/,
    /Explicit opt-in only/,
  ]);
  const liveSearchRe = [
    /SKILL\.md/,
    /web_search/,
    /x_keyword_search/,
    /--readonly/,
    /readonly: true/,
    /grok login/,
  ];
  const liveSearchForbid = /grok-4\.|image_gen|image_to_video|braid_send|send --to grok/;
  assertReferenceExclusive(
    skillsRoot,
    '',
    'live-search.md',
    'grok',
    liveSearchRe,
    liveSearchForbid
  );
}

function assertAgyReferences(agyPluginDir, platform = process.platform) {
  const skillsRoot = path.join(agyPluginDir, 'skills');
  const agyCodexSkill = fs.readFileSync(path.join(skillsRoot, 'braid-codex', 'SKILL.md'), 'utf8');
  assert.match(agyCodexSkill, /references\/draw\.md/);
  assert.match(agyCodexSkill, /only when explicitly requested via Codex/i);
  assert.match(
    fs.readFileSync(path.join(skillsRoot, 'braid-grok', 'SKILL.md'), 'utf8'),
    /references\/live-search\.md/
  );
  const agyJobsSkill = fs.readFileSync(path.join(skillsRoot, 'braid-jobs', 'SKILL.md'), 'utf8');
  assert.match(agyJobsSkill, /send --to <target> --wait/);
  assertReferenceExclusive(skillsRoot, 'braid-', 'draw.md', 'codex', [
    /\$imagegen/,
    /--effort low/,
    /Explicit opt-in only/,
  ]);
  const liveSearchRe = [/SKILL\.md/, /web_search/, /x_keyword_search/, /--readonly/, /grok login/];
  const liveSearchForbid = /grok-4\.|image_gen|image_to_video|braid_send|send --to grok/;
  assertReferenceExclusive(
    skillsRoot,
    'braid-',
    'live-search.md',
    'grok',
    liveSearchRe,
    liveSearchForbid
  );
  assert.equal(fs.existsSync(path.join(skillsRoot, 'braid-flow', 'SKILL.md')), false);
  const agyDraw = fs.readFileSync(path.join(skillsRoot, 'braid-codex/references/draw.md'), 'utf8');
  if (platform === 'win32') {
    assert.match(agyCodexSkill, /send --to codex --wait/);
    assert.match(agyCodexSkill, /continue --id <job-id> --wait/);
    assert.match(agyCodexSkill, /Never split `send` and `wait`/);
    assert.match(agyDraw, /send --to codex --wait --effort low/);
  } else {
    assert.match(agyCodexSkill, /Batch vs\. separate `wait`/);
    assert.match(agyCodexSkill, /Single-command option \(`--wait`\)/);
    assert.doesNotMatch(agyCodexSkill, /send --to codex --wait/);
    assert.doesNotMatch(agyDraw, /send --to codex --wait/);
  }
}
const MCP_CWD_SCHEMA_RE = /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/;

async function assertMarketplaceMcpLaunch(marketPluginRoot, marketServer, cfgDir) {
  const launchCwd = path.resolve(marketPluginRoot, marketServer.cwd);
  if (process.platform !== 'win32') {
    const launcherPath = path.join(marketPluginRoot, 'mcp', 'run-mcp.sh');
    assert.ok(fs.existsSync(launcherPath), 'marketplace run-mcp.sh must exist');
    assert.notEqual(fs.statSync(launcherPath).mode & 0o111, 0, 'run-mcp.sh must be executable');
  }

  const child = spawn(marketServer.command, marketServer.args || [], {
    cwd: launchCwd,
    env: {
      ...process.env,
      BRAID_HOME: cfgDir,
      BRAID_CONFIG_DIR: cfgDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const childClosed = new Promise((resolve) => child.once('close', resolve));
  try {
    const init = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('marketplace MCP initialize timeout')), 5000);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          clearTimeout(timer);
          resolve(JSON.parse(line));
          return;
        }
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'codex-mcp-client', version: '1.0.0' },
          },
        }) + '\n'
      );
    });
    assert.equal(init.result.serverInfo.name, 'braid');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await Promise.race([childClosed, new Promise((r) => setTimeout(r, 3000))]);
  }
}

test('host installer mounts all detected targets and adheres to host schemas', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-install-'));
  const savedCfgDir = process.env.BRAID_CONFIG_DIR;
  process.env.BRAID_CONFIG_DIR = path.join(tmp, 'cfg');
  try {
    const mkTarget = (id, binary, version) => ({
      id,
      installed: true,
      binary,
      version,
      phase: 1,
      driverReady: true,
    });
    const discovered = {
      agy: mkTarget('agy', FAKE_AGY, '1.5.5-fake'),
      codex: mkTarget('codex', FAKE_CODEX, '0.167.2-fake'),
      claude: mkTarget('claude', FAKE_CLAUDE, '2.1.322-fake'),
      dsh: mkTarget('dsh', FAKE_DSH, '0.2.2-rc.1-fake'),
      grok: mkTarget('grok', FAKE_GROK, '1.0.93-fake'),
    };

    const agyPluginsRoot = path.join(tmp, 'agy-plugins');
    const agyRes = installForAgyHost({ discovered, pluginsRoot: agyPluginsRoot });
    const targets = ['agy', 'codex', 'claude', 'dsh', 'grok'];
    assert.deepEqual(agyRes.skills, [...targets.map((t) => `braid-${t}`), 'braid-jobs']);
    assert.equal(fs.existsSync(path.join(agyRes.pluginDir, 'skills', 'braid-flow')), false);
    for (const id of targets) {
      const p = path.join(agyRes.pluginDir, 'skills', `braid-${id}`, 'SKILL.md');
      assertVerbatimSkillContract(fs.readFileSync(p, 'utf8'), id);
    }
    assertAgyReferences(agyRes.pluginDir);
    const otherPlatform = process.platform === 'win32' ? 'darwin' : 'win32';
    const otherRes = installForAgyHost({
      discovered,
      platform: otherPlatform,
      pluginsRoot: path.join(tmp, `agy-plugins-${otherPlatform}`),
    });
    assertAgyReferences(otherRes.pluginDir, otherPlatform);

    const agyManifest = JSON.parse(
      fs.readFileSync(path.join(agyRes.pluginDir, 'plugin.json'), 'utf8')
    );
    const allowedAgyKeys = new Set(
      (
        'name description logo suggestedPrompts displayName version author homepage ' +
        'repository disabled'
      ).split(' ')
    );
    for (const key of Object.keys(agyManifest)) {
      assert.ok(allowedAgyKeys.has(key), `unexpected top-level key in agy plugin.json: ${key}`);
    }

    const codexPkgRoot = path.join(tmp, 'codex-pkg');
    fs.mkdirSync(path.join(codexPkgRoot, 'src', 'mcp'), { recursive: true });
    fs.copyFileSync(MCP_SERVER, path.join(codexPkgRoot, 'src', 'mcp', 'braid-mcp.mjs'));
    const marketRoot = path.join(tmp, 'codex-market');

    const codexRes = installForCodexHost({
      discovered,
      registerWithCodexCli: false,
      packageRoot: codexPkgRoot,
      marketplaceRoot: marketRoot,
    });
    assert.deepEqual(codexRes.skills, [...targets.map((t) => `$braid:${t}`), 'braid:jobs']);
    assert.equal(fs.existsSync(path.join(codexPkgRoot, 'skills', 'flow')), false);
    const codexPlugin = JSON.parse(
      fs.readFileSync(path.join(codexPkgRoot, '.codex-plugin', 'plugin.json'), 'utf8')
    );
    assert.doesNotMatch(codexPlugin.description, /\$braid:flow/);
    assert.match(codexPlugin.description, /\$braid:grok/);
    assertRenderedCodexSkills(codexPkgRoot);

    const mcpJson = JSON.parse(fs.readFileSync(path.join(codexPkgRoot, '.mcp.json'), 'utf8'));
    assert.equal(mcpJson.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    assert.equal(mcpJson.mcpServers.braid.command, 'node');
    assert.equal(mcpJson.mcpServers.braid.cwd, './');
    assert.match(mcpJson.mcpServers.braid.cwd, MCP_CWD_SCHEMA_RE);
    assert.deepEqual(mcpJson.mcpServers.braid.args, ['src/mcp/braid-mcp.mjs']);

    const marketPluginRoot = path.join(marketRoot, 'plugins', 'braid');
    const marketMcpJson = JSON.parse(
      fs.readFileSync(path.join(marketPluginRoot, '.mcp.json'), 'utf8')
    );
    const marketServer = marketMcpJson.mcpServers.braid;
    assert.equal(marketServer.cwd, './');
    assert.match(marketServer.cwd, MCP_CWD_SCHEMA_RE);
    if (process.platform === 'win32') {
      assert.equal(marketServer.command, 'node');
      assert.deepEqual(marketServer.args, ['mcp/braid-mcp.mjs']);
    } else {
      assert.equal(marketServer.command, './mcp/run-mcp.sh');
      assert.equal(marketServer.args, undefined);
    }
    const marketMcpEntry = path.join(marketPluginRoot, 'mcp', 'braid-mcp.mjs');
    assert.ok(fs.existsSync(marketMcpEntry));
    assert.ok(fs.existsSync(path.join(marketPluginRoot, 'mcp', 'tools.mjs')));
    assert.equal(fs.existsSync(path.join(marketPluginRoot, 'mcp', 'flow-tool.mjs')), false);
    assert.ok(fs.existsSync(path.join(marketPluginRoot, 'mcp', 'exec.mjs')));
    await assertMarketplaceMcpLaunch(marketPluginRoot, marketServer, path.join(tmp, 'mcp-cfg'));
    await checkMarketplaceMcp(marketMcpEntry, path.join(tmp, 'mcp-cfg'));
    assert.equal(durationToMs('5m'), 300000);
    assert.equal(JOB_EXIT_CODES.done, 0);
    for (const fn of [parseCliArgs, repoRoot, workspaceStateDir, main]) {
      assert.equal(typeof fn, 'function');
    }
  } finally {
    if (savedCfgDir === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = savedCfgDir;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function checkMarketplaceMcp(entry, dir) {
  const mcp = openMcpSession(entry, { ...process.env, BRAID_HOME: dir, BRAID_CONFIG_DIR: dir });
  try {
    const mList = await mcp.rpc('tools/list', {});
    assert.equal(mList.result.tools.length, 12);
    assert.ok(mList.result.tools.some((t) => t.name === 'braid_send'));
    assert.ok(mList.result.tools.some((t) => t.name === 'braid_worktree'));
    assert.ok(mList.result.tools.some((t) => t.name === 'braid_restart'));
    assert.equal(
      mList.result.tools.some((t) => t.name === 'braid_flow'),
      false
    );
    await checkCodexViews(mcp.rpc);
  } finally {
    await mcp.close();
  }
}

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
    assert.equal(
      registeredDshTools.some((t) => t.name === 'braid_flow'),
      false
    );
  } finally {
    if (savedCfgDir === undefined) delete process.env.BRAID_CONFIG_DIR;
    else process.env.BRAID_CONFIG_DIR = savedCfgDir;
    fs.rmSync(tmpCfg, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function assertMcpModelDescriptionContract(description) {
  assert.match(description, /verbatim/i);
  assert.match(description, /never guess version numbers/i);
  for (const shortcuts of Object.values(TARGET_MODEL_SHORTCUTS)) {
    for (const shortcut of shortcuts) {
      const escaped = shortcut.replaceAll('.', '\\.');
      assert.match(
        description,
        new RegExp(`(^|[^a-z0-9._-])${escaped}([^a-z0-9._-]|$)`, 'i'),
        `MCP model description must include active shortcut "${shortcut}"`
      );
    }
  }
}

test('stdio MCP server handles initialize, tools/list, braid_send, and braid_wait', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-mcp-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: repo });

  const mcp = openMcpSession(MCP_SERVER, {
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
    assertMcpModelDescriptionContract(sendTool.inputSchema.properties.model.description);
    const waitTool = list.result.tools.find((t) => t.name === 'braid_wait');
    assert.ok(waitTool);
    assert.equal(waitTool.inputSchema.properties.ids.type, 'array');
    assert.deepEqual(waitTool.inputSchema.required, ['cwd']);
    const effortEnum = sendTool.inputSchema.properties.effort.enum;
    assert.ok(effortEnum.includes('off'), 'dsh effort "off" must pass the MCP schema');
    assert.ok(effortEnum.includes('minimal'), 'grok effort "minimal" must pass the MCP schema');
    assert.equal(sendTool.inputSchema.properties.caller_session.type, 'string');
    assert.equal(sendTool.inputSchema.properties.caller_title.type, 'string');
    assert.equal(
      list.result.tools.some((t) => t.name === 'braid_flow'),
      false
    );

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

    const readBoard = () => {
      const prevHome = process.env.BRAID_HOME;
      process.env.BRAID_HOME = `${repo}-cfg`;
      try {
        return listWorkspaceBoard(repo);
      } finally {
        if (prevHome === undefined) delete process.env.BRAID_HOME;
        else process.env.BRAID_HOME = prevHome;
      }
    };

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

    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = `${repo}-cfg`;
    try {
      const board = listWorkspaceBoard(repo);
      const firstJob = board.jobs.find((job) => job.id === sendInfo.job_id);
      assert.equal(firstJob.caller_host, 'generic-mcp-client');
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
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
  const pkgRoot = path.resolve(path.dirname(MCP_SERVER), '..', '..');
  const plugin = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'plugin.json'), 'utf8')
  );
  const market = JSON.parse(
    fs.readFileSync(path.join(pkgRoot, '.grok-plugin', 'marketplace.json'), 'utf8')
  );
  assert.equal(plugin.name, 'braid');
  assert.equal(plugin.mcpServers?.braid?.command, 'node');
  assert.deepEqual(plugin.mcpServers?.braid?.args, ['${GROK_PLUGIN_ROOT}/src/mcp/braid-mcp.mjs']);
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
