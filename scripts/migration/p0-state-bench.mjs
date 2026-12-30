import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAID_BIN, FAKE_FILES } from '../../tests/helpers/paths.mjs';

const quick = process.argv.includes('--quick');
const warmups = quick ? 1 : 3;
const runs = quick ? 2 : 20;
const rows = [];
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const childOptions = (cwd) => ({
  cwd,
  windowsHide: true,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Count public JS calls, including misses, but not nested calls made by fs itself.
function watchFs() {
  const calls = { total: 0 };
  const originals = {};
  let nested = false;
  for (const name of [
    'statSync',
    'lstatSync',
    'readFileSync',
    'readdirSync',
    'existsSync',
    'realpathSync',
    'openSync',
    'readSync',
    'closeSync',
    'fstatSync',
    'accessSync',
    'readlinkSync',
    'watch',
  ]) {
    calls[name] = 0;
    const wrap =
      (fn) =>
      (...args) => {
        if (nested) return fn(...args);
        nested = true;
        calls[name]++;
        calls.total++;
        try {
          return fn(...args);
        } finally {
          nested = false;
        }
      };
    const original = fs[name];
    originals[name] = original;
    fs[name] = wrap(original);
    if (original.native) fs[name].native = wrap(original.native);
  }
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    },
  };
}

async function measure(read, count) {
  const meter = count ? watchFs() : null;
  try {
    const start = performance.now();
    let value = read();
    if (value instanceof Promise) value = await value;
    return { ms: performance.now() - start, calls: meter?.calls, value };
  } finally {
    meter?.restore();
  }
}

// One additional replay per row keeps instrumentation out of the latency distribution.
async function sample(name, read) {
  const rawMs = [];
  const { calls, bytes } = await read(true, 0);
  for (let i = 1; i <= warmups + runs; i++) {
    const result = await read(false, i);
    assert.equal(result.bytes, bytes, `${name}: unstable response size`);
    if (i > warmups) rawMs.push(Number(result.ms.toFixed(3)));
  }
  const sorted = [...rawMs].sort((a, b) => a - b);
  const rank = (p) => sorted[Math.ceil(runs * p) - 1];
  rows.push({ name, p50: rank(0.5), p90: rank(0.9), max: rank(1), calls, bytes, rawMs });
  return calls;
}

function coldProcess(repo, args, count) {
  const argv = count ? ['--import', `${import.meta.url}?count`, ...args] : args;
  const options = childOptions(repo);
  const start = performance.now();
  const result = spawnSync(process.execPath, argv, options);
  const ms = performance.now() - start;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const calls = count ? JSON.parse(result.stderr.trim().split('\n').at(-1)) : undefined;
  return { ms, calls, stdout: result.stdout, bytes: Buffer.byteLength(result.stdout) };
}

async function emptyQueries(repo) {
  const { jobStatusOutcome } = await import('../../src/job-status.mjs');
  const { callTool } = await import('../../src/mcp/tools.mjs');
  const { runInProcess } = await import('../../src/mcp/in-process.mjs');
  const expected = 'No braid jobs recorded in this repository.';
  const checkEmpty = () => {
    assert.equal(fs.existsSync(path.join(process.env.BRAID_HOME, 'trajectories')), false);
  };
  await sample('node', (count) => {
    const result = coldProcess(repo, ['-e', ''], count);
    assert.equal(result.stdout, '');
    return result;
  });
  const cli = await sample('cli', (count) => {
    const result = coldProcess(repo, [BRAID_BIN, 'status', '--json'], count);
    assert.equal(result.stdout, `${expected}\n`);
    checkEmpty();
    return result;
  });
  assert.ok(cli.readFileSync > 0);
  const job = () => jobStatusOutcome(repo);
  assert.equal(job().exitCode, 0);
  const jobCalls = await sample('job', async (count) => {
    const { ms, calls, value } = await measure(job, count);
    assert.deepEqual(value, { text: expected, exitCode: 0 });
    checkEmpty();
    return { ms, calls, bytes: jsonBytes(value) };
  });
  assert.ok(jobCalls.readFileSync > 0);
  const direct = await runInProcess(BRAID_BIN, 'braid_status', {}, repo);
  assert.equal(direct?.stdout, expected);
  const mcp = () => callTool(BRAID_BIN, 'braid_status', { cwd: repo });
  await mcp();
  const calls = await sample('mcp', async (count) => {
    const { ms, calls, value } = await measure(mcp, count);
    assert.equal(value.isError, false);
    assert.equal(value.content[0].text, expected);
    checkEmpty();
    return { ms, calls, bytes: jsonBytes(value) };
  });
  assert.ok(calls.statSync > 0 && calls.readFileSync > 0, 'MCP must read state in process');
}

async function fixture(repo, size) {
  const { workspaceStateDir } = await import('../../src/job-store.mjs');
  const { buildJobArtifactPaths } = await import('../../src/worker-shared.mjs');
  const dir = workspaceStateDir(repo);
  const jobs = Array.from({ length: size }, (_, i) => {
    const id = `codex-${String(i).padStart(3, '0')}`;
    const files = buildJobArtifactPaths(path.join(dir, 'jobs'), id);
    fs.writeFileSync(files.spec_file, JSON.stringify({ prompt: `任务 ${id}` }));
    return {
      id,
      cwd: repo,
      target: 'codex',
      status: 'done',
      readonly: true,
      started_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:01:00.000Z',
      ...files,
    };
  });
  // Fixed-width revisions exercise invalidation even if file size does not change.
  return (revision) => {
    const tag = String(revision).padStart(2, '0');
    const stamp = 1767225660 + revision * 2;
    const write = (file, body) => {
      fs.writeFileSync(file, body);
      fs.utimesSync(file, stamp, stamp);
    };
    for (const job of revision ? [jobs[0]] : jobs) {
      job.model = `model-${tag}`;
      write(job.result_file, `结果 ${job.id} ${tag}`);
      const meta = { status: 'done', reason: `reason-${tag}` };
      write(`${job.result_file}.status.json`, JSON.stringify(meta));
    }
    write(path.join(dir, 'state.json'), JSON.stringify({ workspace_root: repo, jobs }));
    return tag;
  };
}

async function boardRead(repo, size, count, { plain, etag, tag = '00' } = {}) {
  const { listWorkspaceBoard } = await import('../../src/sidebar-state.mjs');
  const options = { currentHost: 'agy' };
  // The sidecar passes null on a first GET; omitting the field skips settledVersion entirely.
  if (!plain) options.ifNoneMatch = etag ? `"${etag}"` : null;
  const { ms, calls, value } = await measure(() => listWorkspaceBoard(repo, options), count);
  assert.ok(value.etag);
  if (tag === null) {
    assert.deepEqual(value, { not_modified: true, etag });
  } else {
    assert.notEqual(value.etag, etag);
    assert.equal(value.jobs.length, size);
    if (size) {
      const changed = value.jobs.find((job) => job.id === 'codex-000');
      assert.equal(changed.model, `model-${tag}`);
      assert.equal(changed.reason, `reason-${tag}`);
      assert.equal(changed.latest_text, `结果 codex-000 ${tag}`);
    }
  }
  return { ms, calls, bytes: jsonBytes(value), etag: value.etag };
}

// Exercise the actual route with an in-memory response, outside board timings.
async function checkHttp(repo, etag, size) {
  const { serveGetRoute } = await import('../../src/sidecar/routes.mjs');
  const url = new URL('http://localhost/api/board');
  const bytes = [];
  for (const status of [200, 304]) {
    const headers = status === 304 ? { 'if-none-match': `"${etag}"` } : {};
    const res = {
      writeHead(code, fields) {
        assert.equal(code, status);
        assert.equal(fields.ETag, `"${etag}"`);
      },
      end(body = '') {
        if (status === 200) assert.equal(JSON.parse(body).jobs.length, size);
        else assert.equal(body, '');
        bytes.push(Buffer.byteLength(body));
      },
    };
    await serveGetRoute({ method: 'GET', headers }, res, url, repo);
  }
  assert.equal(bytes.length, 2);
  return { size, okBytes: bytes[0], notModifiedBytes: bytes[1] };
}

async function boardQueries(repo, size) {
  const revise = size ? await fixture(repo, size) : null;
  if (revise) revise(0);
  let etag;
  const cold = await sample(`${size}/cold`, (count) => {
    const args = [fileURLToPath(import.meta.url), '--cold', String(size), String(count)];
    const result = JSON.parse(execFileSync(process.execPath, args, childOptions(repo)));
    etag ??= result.etag;
    assert.equal(result.etag, etag);
    return result;
  });
  assert.ok(cold.statSync > 0 && cold.readdirSync > 0);
  assert.equal(cold.readSync, size);
  await boardRead(repo, size, false);
  for (const mode of ['hot', 'plain']) {
    const hot = await sample(`${size}/${mode}`, async (count) => {
      const result = await boardRead(repo, size, count, { plain: mode === 'plain' });
      assert.equal(result.etag, etag);
      return result;
    });
    assert.equal(hot.readSync, 0);
  }
  const match = (count) => boardRead(repo, size, count, { etag, tag: null });
  await sample(`${size}/etag`, match);
  if (revise) {
    const changed = await sample(`${size}/change`, async (count, i) => {
      const tag = revise(i + 1);
      const result = await boardRead(repo, size, count, { etag, tag });
      etag = result.etag;
      return result;
    });
    assert.equal(changed.readSync, 1);
    await match(false);
  }
  return checkHttp(repo, etag, size);
}

function report(http) {
  const cpus = os.cpus();
  const env = {
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: cpus[0].model,
    threads: cpus.length,
    ramGiB: Number((os.totalmem() / 2 ** 30).toFixed(2)),
    node: process.version,
  };
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ env, warmups, runs, rows, http }));
    return;
  }
  console.log(env, { warmups, runs });
  console.log('ms: name p50 p90 max bytes | fs:', Object.keys(rows[0].calls).join(' '));
  for (const { name, p50, p90, max, bytes, calls } of rows) {
    console.log(name, p50, p90, max, bytes, '|', ...Object.values(calls));
  }
  console.table(http);
  for (const { name, rawMs } of rows) console.log(name, JSON.stringify(rawMs));
}

async function run(root) {
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  for (const key of Object.keys(process.env)) {
    if (/^(BRAID_|GIT_|ANTIGRAVITY_|NODE_OPTIONS$)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_NO_UPDATE_CHECK: '1',
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    DSH_HOME: path.join(root, 'dsh'),
    GROK_HOME: path.join(root, 'grok'),
  });
  for (const [name, file] of Object.entries(FAKE_FILES)) {
    process.env[`${name.toUpperCase()}_BIN`] = file;
  }
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], childOptions(repo));
  const probe = watchFs();
  statSync(repo);
  probe.restore();
  assert.equal(probe.calls.statSync, 1, 'named node:fs import not intercepted');
  const { clearRepoFamilyCaches } = await import('../../src/repo-family.mjs');
  try {
    await emptyQueries(repo);
    const http = [await boardQueries(repo, 0)];
    assert.equal(fs.existsSync(path.join(home, 'trajectories')), false);
    for (const size of [1, 50, 200, 500]) http.push(await boardQueries(repo, size));
    report(http);
  } finally {
    clearRepoFamilyCaches();
  }
}

if (new URL(import.meta.url).search === '?count') {
  const meter = watchFs();
  process.once('exit', () => console.error(JSON.stringify(meter.calls)));
} else if (process.argv[2] === '--cold') {
  const repo = process.cwd();
  assert.equal(process.env.BRAID_HOME, path.resolve(repo, '../home'));
  const result = await boardRead(repo, Number(process.argv[3]), process.argv[4] === 'true');
  console.log(JSON.stringify(result));
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-p0-state-'));
  try {
    await run(fs.realpathSync.native(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
