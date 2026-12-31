import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { callTool, appTools, rpcSync } from '../helpers/mcp.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';
import { updateState, workspaceStateDir } from '../helpers/state.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';

const BUDGET_BYTES = 7800;
const STARTED_AT = '2026-12-06T00:00:00.000Z';
const FINISHED_AT = '2026-12-06T00:01:00.000Z';

function seedJob(repo, id, overrides = {}, resultBody = `Reply body for ${id}`) {
  const jobsDir = path.join(workspaceStateDir(repo), 'jobs');
  const resultFile = path.join(jobsDir, `${id}.result.md`);
  fs.writeFileSync(resultFile, resultBody);
  fs.writeFileSync(
    `${resultFile}.status.json`,
    JSON.stringify({ status: overrides.status || 'done' })
  );
  const job = {
    id,
    target: 'codex',
    status: 'done',
    cwd: repo,
    readonly: true,
    model: 'sol',
    effort: 'high',
    started_at: STARTED_AT,
    finished_at: FINISHED_AT,
    spec_file: path.join(jobsDir, `${id}.spec.json`),
    log_file: path.join(jobsDir, `${id}.log`),
    events_file: path.join(jobsDir, `${id}.events.ndjson`),
    progress_file: path.join(jobsDir, `${id}.progress.json`),
    result_file: resultFile,
    conversation_id: `conv-${id}`,
    ...overrides,
  };
  updateState((st) => {
    st.jobs.push(job);
  }, repo);
  return job;
}

function textOf(res) {
  return res.content.map((part) => part.text).join('\n');
}

function stripVolatile(value) {
  const copy = JSON.parse(JSON.stringify(value));
  delete copy.observed_at;
  delete copy.elapsed_seconds;
  return copy;
}

function createManagedWorktreeForTest(repo, home, name) {
  const canonical = fs.realpathSync.native(repo);
  const slug =
    path
      .basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'workspace';
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 10);
  const bucket = path.join(home, 'worktrees', `${slug}-${digest}`);
  const wtPath = path.join(bucket, name);
  fs.mkdirSync(bucket, { recursive: true });
  const added = spawnSync('git', ['worktree', 'add', '-b', `braid/${name}`, wtPath, 'HEAD'], {
    cwd: canonical,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(added.status, 0, added.stderr || added.stdout);
  return { name, path: wtPath, branch: `braid/${name}` };
}

function initRepo(repo) {
  spawnSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@braid.local'], { cwd: repo, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Braid Test'], { cwd: repo, windowsHide: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# preflight\n');
  spawnSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, windowsHide: true });
}

test('MCP braid_result matches CLI plain/redacted/markdown output', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const secret = 'ghp_' + 'a'.repeat(24);
    seedJob(repo, 'codex-plain');
    seedJob(repo, 'codex-secret', {}, `token ${secret}`);
    const runCli = (...args) => runBraidInHome(['result', ...args], { cwd: repo, home });

    const plainCli = runCli('codex-plain');
    assert.equal(plainCli.code, 0, plainCli.stderr);
    const plainTool = await callTool(BRAID_BIN, 'braid_result', { cwd: repo, id: 'codex-plain' });
    assert.equal(plainTool.isError, false);
    assert.equal(textOf(plainTool).trim(), plainCli.stdout.trim());

    const redactedCli = runCli('codex-secret', '--redact');
    assert.equal(redactedCli.code, 0, redactedCli.stderr);
    assert.match(redactedCli.stdout, /\[REDACTED:GITHUB_TOKEN\]/u);
    const redactedTool = await callTool(BRAID_BIN, 'braid_result', {
      cwd: repo,
      id: 'codex-secret',
      redact: true,
    });
    assert.equal(textOf(redactedTool).trim(), redactedCli.stdout.trim());

    const markdownCli = runCli('codex-plain', '--markdown');
    assert.equal(markdownCli.code, 0, markdownCli.stderr);
    const markdownTool = await callTool(BRAID_BIN, 'braid_result', {
      cwd: repo,
      id: 'codex-plain',
      markdown: true,
    });
    assert.match(textOf(markdownTool), /# Delegation debrief: codex-plain/u);
  });
});

test('braid_result treats attention as a structured outcome and reports missing jobs', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    seedJob(repo, 'codex-attention', { status: 'attention' });
    seedJob(repo, 'codex-running', { status: 'running', pid: process.pid });

    const attentionTool = await callTool(BRAID_BIN, 'braid_result', {
      cwd: repo,
      id: 'codex-attention',
    });
    assert.equal(attentionTool.isError, false, textOf(attentionTool));
    assert.match(textOf(attentionTool), /status=attention/u);
    assert.equal(runBraidInHome(['result', 'codex-attention'], { cwd: repo, home }).code, 5);

    const running = runBraidInHome(['result', 'codex-running'], { cwd: repo, home });
    assert.equal(running.code, 1);
    assert.match(`${running.stdout}${running.stderr}`, /still running/u);
    const missing = runBraidInHome(['result', 'codex-missing'], { cwd: repo, home });
    assert.equal(missing.code, 1);
    assert.match(`${missing.stdout}${missing.stderr}`, /no job "codex-missing"/u);
  });
});

test('MCP braid_worktree list matches the CLI JSON payload', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    initRepo(repo);
    const wt = createManagedWorktreeForTest(repo, home, 'fast-list');
    assert.ok(fs.existsSync(wt.path));
    const cli = runBraidInHome(['worktree', 'list', '--json'], { cwd: repo, home });
    assert.equal(cli.code, 0, cli.stderr);
    const tool = await callTool(BRAID_BIN, 'braid_worktree', { cwd: repo, action: 'list' });
    assert.equal(tool.isError, false, textOf(tool));
    assert.deepEqual(JSON.parse(textOf(tool)), JSON.parse(cli.stdout));
  });
});

test('MCP braid_observe matches the CLI output', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    seedJob(repo, 'codex-parity');
    const cliObserve = runBraidInHome(['observe', 'codex-parity'], { cwd: repo, home });
    assert.equal(cliObserve.code, 0, cliObserve.stderr);
    const mcpObserve = await callTool(BRAID_BIN, 'braid_observe', {
      cwd: repo,
      id: 'codex-parity',
    });
    assert.deepEqual(
      stripVolatile(JSON.parse(textOf(mcpObserve))),
      stripVolatile(JSON.parse(cliObserve.stdout))
    );
  });
});

test('braid_status slims single-job records unless verbose: true', async () => {
  await withTempWorkspace(async ({ repo }) => {
    seedJob(repo, 'codex-slim');
    const slim = await callTool(BRAID_BIN, 'braid_status', { cwd: repo, id: 'codex-slim' });
    const full = await callTool(BRAID_BIN, 'braid_status', {
      cwd: repo,
      id: 'codex-slim',
      verbose: true,
    });
    assert.equal(slim.isError, false);
    const slimText = textOf(slim);
    const fullText = textOf(full);
    assert.equal(JSON.parse(slimText).status, 'done');
    assert.ok(slimText.length < fullText.length, 'slim response must be strictly smaller');
  });
});

test('braid_status uses the same fields, redaction and errors on the MCP path', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const secret = 'ghp_' + 'b'.repeat(24);
    const id = 'codex-status';
    seedJob(repo, id, { reason: secret, status: 'attention' });
    for (const query of [{ id }, { id, verbose: true }, {}, { id: 'missing' }]) {
      const fast = await callTool(BRAID_BIN, 'braid_status', { cwd: repo, ...query });
      assert.equal(fast.isError, query.id === 'missing');
      const text = textOf(fast);
      assert.equal(text.includes(secret), false);
      if (query.id === id) {
        assert.equal(JSON.parse(text).reason, '[REDACTED:GITHUB_TOKEN]');
      } else if (!query.id) {
        assert.equal(text.includes(' | branch | reason'), Boolean(query.verbose));
      } else {
        assert.match(text, /no job "missing" in this repository/u);
      }
    }
    const cli = runBraidInHome(['status', id], { cwd: repo, home });
    assert.equal(cli.code, 5);
  });
});

test('MCP tool schema stays inside the v1.3 byte budget', () => {
  const tools = rpcSync('tools/list', {}).tools;
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  assert.ok(bytes <= BUDGET_BYTES, `tools schema ${bytes} bytes must stay <= ${BUDGET_BYTES}`);
  const appBytes = Buffer.byteLength(JSON.stringify(appTools()));
  assert.ok(
    appBytes <= BUDGET_BYTES,
    `appTools schema ${appBytes} bytes must stay <= ${BUDGET_BYTES}`
  );
  const worktree = tools.find((tool) => tool.name === 'braid_worktree');
  assert.ok(worktree, 'braid_worktree must be registered');
  assert.deepEqual(worktree.inputSchema.properties.action.enum, ['list', 'cleanup', 'preflight']);
  assert.equal(worktree.inputSchema.properties.target_ref.type, 'string');
  const result = tools.find((tool) => tool.name === 'braid_result');
  assert.equal(result.inputSchema.properties.markdown.type, 'boolean');
  assert.equal(result.inputSchema.properties.redact.type, 'boolean');
  const status = tools.find((tool) => tool.name === 'braid_status');
  assert.equal(status.inputSchema.properties.verbose.type, 'boolean');
});

test('dsh registers braid_models, braid_worktree, braid_restart and braid_flow from TOOLS', () => {
  const registered = [];
  applyDshPlugin({
    inject(deps, fn) {
      if (deps[0] === 'tools') {
        fn({ get: () => null, tools: { register: (tool) => registered.push(tool) } });
      }
    },
  });
  const models = registered.find((tool) => tool.name === 'braid_models');
  assert.ok(models, 'dsh must register braid_models');
  assert.equal(models.parameters.properties.fast.type, 'boolean');
  const worktree = registered.find((tool) => tool.name === 'braid_worktree');
  assert.ok(worktree, 'dsh must register braid_worktree');
  assert.deepEqual(worktree.parameters.required, ['action']);
  const restart = registered.find((tool) => tool.name === 'braid_restart');
  assert.ok(restart, 'dsh must register braid_restart');
  assert.deepEqual(restart.parameters.required, ['id']);
  const flow = registered.find((tool) => tool.name === 'braid_flow');
  assert.ok(flow, 'dsh must register braid_flow');
  assert.deepEqual(flow.parameters.required, ['action', 'id']);
});
