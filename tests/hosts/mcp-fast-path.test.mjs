import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { callTool, TOOLS } from '../../src/mcp/tools.mjs';
import { runInProcess } from '../../src/mcp/in-process.mjs';
import { workspaceStateDir } from '../../src/job-store.mjs';
import { MODELS_CACHE_VERSION } from '../../src/model-catalog.mjs';
import { apply as applyDshPlugin } from '../../dsh/index.mjs';
import { BRAID_BIN } from '../helpers/paths.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';

// v1.3 added `braid_wait.fail_fast`; the ceiling still has to hold every registered tool.
const BUDGET_BYTES = 7800;
const FAST_PATH_MS = 15;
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
    native: { output: 'x'.repeat(4096) },
    ...overrides,
  };
  const stateFile = path.join(workspaceStateDir(repo), 'state.json');
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { workspace_root: repo, jobs: [] };
  state.jobs.push(job);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return job;
}

// A fresh cache entry keeps `braid_models` off the (slow, networked) agy probe.
function seedModelsCache(home) {
  const now = Date.now();
  fs.writeFileSync(
    path.join(home, 'models-cache.json'),
    JSON.stringify({
      version: MODELS_CACHE_VERSION,
      updated_at: new Date(now).toISOString(),
      targets: {
        agy: {
          target: 'agy',
          source: 'agy models',
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
          fetched_at: now,
          cached: false,
        },
      },
    })
  );
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function warmMedian(fn, runs = 5) {
  await fn();
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const startedAt = performance.now();
    await fn();
    samples.push(performance.now() - startedAt);
  }
  return median(samples);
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

test('read-only MCP tools answer in-process well under 15ms', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    seedJob(repo, 'codex-fast');
    seedModelsCache(home);
    const cases = [
      ['braid_observe', { cwd: repo, id: 'codex-fast' }],
      ['braid_status', { cwd: repo, id: 'codex-fast' }],
      ['braid_status', { cwd: repo }],
      ['braid_models', { cwd: repo, fast: true }],
      ['braid_result', { cwd: repo, id: 'codex-fast' }],
      ['braid_result', { cwd: repo, id: 'codex-fast', redact: true }],
      ['braid_result', { cwd: repo, id: 'codex-fast', markdown: true }],
      ['braid_worktree', { cwd: repo, action: 'list' }],
    ];
    for (const [name, args] of cases) {
      const res = await callTool(BRAID_BIN, name, args);
      assert.equal(res.isError, false, `${name} failed: ${textOf(res)}`);
      const ms = await warmMedian(() => callTool(BRAID_BIN, name, args));
      assert.ok(ms < FAST_PATH_MS, `${name} warm median ${ms.toFixed(1)}ms must be < 15ms`);
    }
    // A CLI-shaped payload from `runInProcess` proves the tool never spawned the braid CLI.
    const direct = await runInProcess(BRAID_BIN, 'braid_observe', { id: 'codex-fast' }, repo, null);
    assert.ok(direct);
    assert.equal(direct.exitCode, 0);
    assert.match(direct.stdout, /"job_id":"codex-fast"/u);
  });
});

test('in-process braid_result matches CLI plain/redacted/markdown output', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const secret = 'ghp_' + 'a'.repeat(24);
    seedJob(repo, 'codex-plain');
    seedJob(repo, 'codex-secret', {}, `token ${secret}`);
    const runCli = (...args) =>
      spawnSync(process.execPath, [BRAID_BIN, ...args], {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
      });

    const plainCli = runCli('result', 'codex-plain');
    assert.equal(plainCli.status, 0, plainCli.stderr);
    const plainFast = await runInProcess(BRAID_BIN, 'braid_result', { id: 'codex-plain' }, repo);
    assert.equal(plainFast.exitCode, 0);
    assert.equal(plainFast.stdout, plainCli.stdout);
    const plainTool = await callTool(BRAID_BIN, 'braid_result', { cwd: repo, id: 'codex-plain' });
    assert.equal(plainTool.isError, false);
    assert.equal(textOf(plainTool), plainCli.stdout.trim());

    const redactedCli = runCli('result', 'codex-secret', '--redact');
    assert.equal(redactedCli.status, 0, redactedCli.stderr);
    assert.match(redactedCli.stdout, /\[REDACTED:GITHUB_TOKEN\]/u);
    const redactedFast = await runInProcess(
      BRAID_BIN,
      'braid_result',
      { id: 'codex-secret', redact: true },
      repo
    );
    assert.equal(redactedFast.exitCode, 0);
    assert.equal(redactedFast.stdout, redactedCli.stdout);
    const unredactedFast = await runInProcess(
      BRAID_BIN,
      'braid_result',
      { id: 'codex-secret' },
      repo
    );
    assert.match(unredactedFast.stdout, new RegExp(secret, 'u'));

    const markdownCli = runCli('result', 'codex-plain', '--markdown');
    assert.equal(markdownCli.status, 0, markdownCli.stderr);
    const markdownFast = await runInProcess(
      BRAID_BIN,
      'braid_result',
      { id: 'codex-plain', markdown: true },
      repo
    );
    assert.equal(markdownFast.exitCode, 0);
    assert.equal(markdownFast.stdout, markdownCli.stdout);
    assert.match(markdownFast.stdout, /# Delegation debrief: codex-plain/u);
  });
});

test('braid_result treats attention as a structured outcome and reports missing jobs', async () => {
  await withTempWorkspace(async ({ repo }) => {
    seedJob(repo, 'codex-attention', { status: 'attention' });
    seedJob(repo, 'codex-running', { status: 'running', pid: process.pid });

    const attention = await runInProcess(
      BRAID_BIN,
      'braid_result',
      { id: 'codex-attention' },
      repo
    );
    assert.equal(attention.exitCode, 5);
    const attentionTool = await callTool(BRAID_BIN, 'braid_result', {
      cwd: repo,
      id: 'codex-attention',
    });
    assert.equal(attentionTool.isError, false, textOf(attentionTool));
    assert.match(textOf(attentionTool), /status=attention/u);

    const running = await runInProcess(BRAID_BIN, 'braid_result', { id: 'codex-running' }, repo);
    assert.equal(running.exitCode, 1);
    assert.match(running.stdout, /still running/u);
    const missing = await runInProcess(BRAID_BIN, 'braid_result', { id: 'codex-missing' }, repo);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stdout, /no job "codex-missing"/u);
  });
});

test('in-process braid_worktree list matches the CLI JSON payload', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const cli = spawnSync(process.execPath, [BRAID_BIN, 'worktree', 'list', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cli.status, 0, cli.stderr);
    const fast = await runInProcess(BRAID_BIN, 'braid_worktree', { action: 'list' }, repo);
    assert.ok(fast);
    assert.equal(fast.exitCode, 0);
    assert.deepEqual(JSON.parse(fast.stdout), JSON.parse(cli.stdout));
  });
});

test('in-process observe matches the CLI output', async () => {
  await withTempWorkspace(async ({ repo }) => {
    seedJob(repo, 'codex-parity');
    const cliObserve = spawnSync(process.execPath, [BRAID_BIN, 'observe', 'codex-parity'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cliObserve.status, 0, cliObserve.stderr);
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

test('callTool falls back to the CLI when braidBin has no sibling package src/', async () => {
  await withTempWorkspace(async ({ repo }) => {
    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-fake-bin-'));
    const binDir = path.join(fakeRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const marker = path.join(fakeRoot, 'spawned.txt');
    const fakeBin = path.join(binDir, 'braid.mjs');
    fs.writeFileSync(
      fakeBin,
      `import fs from 'node:fs';\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '));\n` +
        `process.stdout.write('fallback-ok');\n`
    );
    try {
      assert.equal(await runInProcess(fakeBin, 'braid_status', {}, repo, null), null);
      const res = await callTool(fakeBin, 'braid_status', { cwd: repo });
      assert.equal(res.isError, false);
      assert.equal(textOf(res), 'fallback-ok');
      assert.match(fs.readFileSync(marker, 'utf8'), /^status/u);
      assert.equal(await runInProcess(fakeBin, 'braid_result', { id: 'x' }, repo, null), null);
      const resultRes = await callTool(fakeBin, 'braid_result', { cwd: repo, id: 'x' });
      assert.equal(textOf(resultRes), 'fallback-ok');
      assert.match(fs.readFileSync(marker, 'utf8'), /^result x/u);
      assert.equal(
        await runInProcess(fakeBin, 'braid_worktree', { action: 'list' }, repo, null),
        null
      );
      const worktreeRes = await callTool(fakeBin, 'braid_worktree', {
        cwd: repo,
        action: 'list',
      });
      assert.equal(textOf(worktreeRes), 'fallback-ok');
      assert.match(fs.readFileSync(marker, 'utf8'), /^worktree list --json/u);
    } finally {
      fs.rmSync(fakeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

test('in-process tools never mutate process.cwd()', async () => {
  await withTempWorkspace(async ({ repo }) => {
    seedJob(repo, 'codex-cwd');
    const before = process.cwd();
    await callTool(BRAID_BIN, 'braid_status', { cwd: repo });
    await callTool(BRAID_BIN, 'braid_observe', { cwd: repo, id: 'codex-cwd' });
    await callTool(BRAID_BIN, 'braid_models', { cwd: repo });
    assert.equal(process.cwd(), before);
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
    const slimText = textOf(slim);
    const fullText = textOf(full);
    const slimJob = JSON.parse(slimText);
    const fullJob = JSON.parse(fullText);
    for (const key of [
      'spec_file',
      'log_file',
      'events_file',
      'progress_file',
      'result_file',
      'native',
    ]) {
      assert.equal(key in slimJob, false, `${key} must be omitted from the default response`);
      assert.equal(key in fullJob, true, `${key} must be present with verbose: true`);
    }
    assert.ok(slimText.length < fullText.length, 'slim response must be strictly smaller');
    assert.equal(slimJob.status, 'done');
    assert.equal(slimJob.thread_id, 'conv-codex-slim');
    assert.equal(slim.isError, false);
  });
});

test('MCP tool schema stays inside the v1.3 byte budget', () => {
  const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
  assert.ok(bytes <= BUDGET_BYTES, `TOOLS schema ${bytes} bytes must stay <= ${BUDGET_BYTES}`);
  assert.equal(TOOLS.length, 12, 'all 12 MCP tools must be registered');
  for (const tool of TOOLS) {
    assert.ok(
      tool.description.length <= 160,
      `${tool.name} description is ${tool.description.length} chars (max 160)`
    );
  }
  const models = TOOLS.find((tool) => tool.name === 'braid_models');
  assert.ok(models, 'braid_models must be registered');
  assert.deepEqual(models.inputSchema.required, ['cwd']);
  assert.equal(models.inputSchema.properties.target.type, 'string');
  const status = TOOLS.find((tool) => tool.name === 'braid_status');
  assert.equal(status.inputSchema.properties.verbose.type, 'boolean');
  const result = TOOLS.find((tool) => tool.name === 'braid_result');
  assert.equal(result.inputSchema.properties.markdown.type, 'boolean');
  assert.equal(result.inputSchema.properties.redact.type, 'boolean');
  const send = TOOLS.find((tool) => tool.name === 'braid_send');
  assert.equal(send.inputSchema.properties.caller_session.type, 'string');
  assert.equal(send.inputSchema.properties.caller_title.type, 'string');
  const cont = TOOLS.find((tool) => tool.name === 'braid_continue');
  assert.equal(cont.inputSchema.properties.caller_session.type, 'string');
  const worktree = TOOLS.find((tool) => tool.name === 'braid_worktree');
  assert.deepEqual(worktree.inputSchema.properties.action.enum, ['list', 'cleanup']);
  assert.deepEqual(worktree.inputSchema.required, ['cwd', 'action']);
  const restart = TOOLS.find((tool) => tool.name === 'braid_restart');
  assert.deepEqual(restart.inputSchema.required, ['cwd', 'id']);
});

test('dsh registers braid_models, braid_worktree and braid_restart from TOOLS', () => {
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
  assert.equal(models.parameters.properties.verbose, undefined);
  assert.equal(models.parameters.properties.fast.type, 'boolean');
  const worktree = registered.find((tool) => tool.name === 'braid_worktree');
  assert.ok(worktree, 'dsh must register braid_worktree');
  assert.deepEqual(worktree.parameters.required, ['action']);
  assert.equal(worktree.parameters.properties.cwd.type, 'string');
  const restart = registered.find((tool) => tool.name === 'braid_restart');
  assert.ok(restart, 'dsh must register braid_restart');
  assert.deepEqual(restart.parameters.required, ['id']);
});
