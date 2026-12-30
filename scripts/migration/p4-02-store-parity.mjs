// The adapter is an ignored Rust integration test, not a production bridge or a JS fallback.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { patchGlobalConfig, routingRevision } from '../../src/config.mjs';
import { applyConfigPatch } from '../../src/config-patch.mjs';
import {
  hasCurrentResult,
  inspectJob,
  loadTrajectoryJobs,
  readFinalStatusMeta,
  settledInState,
  updateTrajectoryState,
} from '../../src/job-store.mjs';
import { readRoutingState, reserveSessionAutoDelegate } from '../../src/routing-state.mjs';
import { readSessionNotes } from '../../src/session-tree.mjs';
import { withStateLock } from '../../src/state-lock.mjs';
import { steerExecutionId } from '../../src/steer.mjs';
import { buildJobArtifactPaths } from '../../src/worker-shared.mjs';
import { FAKE_FILES, ROOT_DIR } from '../../tests/helpers/paths.mjs';

const target = join(ROOT_DIR, 'rust', 'target');
const base = join(target, 'tmp');
const options = { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true, timeout: 60000 };
const run = promisify(execFile);
const args = ['--ignored', '--exact', 'parity_worker', '--nocapture'];
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const at = '2026-12-30T11:22:33.000Z';

function build() {
  const cargo = [
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--target-dir',
    target,
    '--locked',
    '-p',
    'braid-core',
    '--test',
    'job_store',
    '--no-run',
    '--message-format=json',
  ];
  const output = execFileSync('cargo', cargo, { ...options, timeout: 180000 });
  const artifact = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((row) => row.target?.name === 'job_store' && row.executable);
  assert.ok(artifact, 'missing Rust job_store executable');
  return artifact.executable;
}

async function jobs(dir, rust) {
  const file = join(dir, 'state.json');
  const jobsDir = join(dir, 'jobs');
  fs.mkdirSync(jobsDir);
  const current = () => loadTrajectoryJobs(dir, { strict: true })[0];
  const extra = { future: [null, false, 0] };
  updateTrajectoryState(dir, (state) => {
    state.extra = extra;
    state.jobs.push({
      id: 'flow',
      target: 'flow',
      started_at: at,
      status: 'running',
      extension: 'js',
      workflow: { phase: 'running', x: ['js'] },
      ...buildJobArtifactPaths(jobsDir, 'flow'),
    });
  });
  write(join(dir, 'launch.json'), current());
  updateTrajectoryState(dir, ({ jobs }) => {
    jobs[0].workflow.execution_seq = 2;
  });
  await rust('old-startup');
  assert.equal(current().pid, undefined);
  await rust('record');
  const first = current();
  assert.equal(first.pid, 42);
  assert.equal(first.target_pid, 43);
  assert.deepEqual(first.workflow, { phase: 'running', x: ['js'], execution_seq: 2 });
  assert.equal(readSessionNotes(dir).demo, 'ready');
  const registered = loadTrajectoryJobs(dir)[1];
  for (const [key, path] of Object.entries(buildJobArtifactPaths(jobsDir, 'rust'))) {
    assert.equal(registered[key], path);
  }
  const body = first.result_file;
  const metadata = `${body}.status.json`;
  write(join(dir, 'previous.json'), first);
  fs.writeFileSync(body, 'old body');
  write(metadata, { status: 'done', execution_seq: 2 });
  updateTrajectoryState(dir, ({ jobs }) => {
    // Only the generation changes; even PID, start and reused paths are identical.
    jobs[0].workflow.execution_seq = 3;
  });
  const before = fs.readFileSync(file);
  const old = fs.readFileSync(metadata);
  await rust('stale');
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readFileSync(metadata), old);
  assert.equal(fs.readFileSync(body, 'utf8'), 'old body');
  assert.equal(readFinalStatusMeta(current()), null);
  for (const step of ['body', 'metadata', 'state']) {
    await rust(step);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.readFileSync(body, 'utf8'), step === 'body' ? 'old body' : 'new body');
    if (step === 'state') assert.equal(readFinalStatusMeta(current()).execution_seq, 3);
    else assert.deepEqual(fs.readFileSync(metadata), old);
    const view = inspectJob(current(), () => ({ state: 'matched' }));
    assert.equal(view.status, 'running');
    assert.equal(settledInState(current(), view), false);
    assert.equal(hasCurrentResult(current()), false);
  }
  await rust('publish');
  const done = current();
  assert.equal(done.status, 'done');
  assert.equal(done.completed_seq, 1);
  assert.equal(hasCurrentResult(done), true);
  assert.equal(done.callback_receipts[0].execution_id, steerExecutionId(done));
  write(join(dir, 'previous.json'), { ...first, status: 'done', finished_at: done.finished_at });
  updateTrajectoryState(dir, ({ jobs }) => {
    jobs[0].callback_receipts[0].opaque = extra;
  });
  await rust('late');
  const receipt = current().callback_receipts[0];
  assert.equal(receipt.status, 'delivered');
  assert.equal(receipt.execution_seq, 3);
  assert.deepEqual(receipt.opaque, extra);
  assert.deepEqual(read(file).extra, extra);
  assert.equal(current().extension, 'js');
  assert.deepEqual(current().workflow.x, ['js']);
  console.log(
    'JS ↔ Rust: extensions intact; stale worker/result/delivery rejected; 3/3 stops safe'
  );
}

async function budget(dir, rust) {
  const sessionKey = 'race';
  assert.equal(reserveSessionAutoDelegate({ sessionKey, maxPerSession: 2, now: 99 }).count, 1);
  const writers = [];
  let competing = false;
  withStateLock(join(dir, 'routing-state.json.lock'), () => {
    writers.push(rust('reserve-a'), rust('reserve-b'));
    // Wait for both processes to publish candidates before opening the gate.
    const deadline = performance.now() + 7000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (performance.now() < deadline) {
      const contenders = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith('routing-state.json.lock.'));
      if (contenders.length === 2) {
        competing = true;
        break;
      }
      Atomics.wait(pause, 0, 0, 5);
    }
  });
  const settled = await Promise.allSettled(writers);
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  assert.ok(competing, 'both Rust processes must contend on the real JS lock');
  const results = ['a', 'b'].map((id) => read(join(dir, `reserve-${id}.json`)));
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  assert.equal(results.find((r) => !r.ok).reason, 'session_budget_exhausted');
  assert.equal(readRoutingState({ now: 101 }).sessions.race.count, 2);
  console.log('routing-state.json: 2 concurrent contenders, 1 granted, 1 rejected, count 2/2');
}

async function config(dir, rust) {
  const file = join(dir, 'config.json');
  const revision = (cfg) => routingRevision(cfg.routing, cfg.ui);
  const initial = patchGlobalConfig({
    routing: { mode: 'suggest', candidates: ['codex'], denyPaths: ['build'] },
    ui: { scenarioOrder: { z: ['other'], a: ['test'] }, profileOrder: ['z', 'a'] },
    agents: { agy: { enabled: true } },
  }).config;
  const patch = {
    routing: { candidates: [' dsh ', 'dsh'], cooldown: { enabled: false } },
    agents: { agy: null, codex: { enabled: false } },
  };
  // Even an unknown ordered object nested inside an array contributes to the JS revision.
  initial.routing.extension = [{ z: 0, a: false }];
  withStateLock(`${file}.lock`, () => write(file, initial));
  fs.writeFileSync(join(dir, 'expected-revision'), revision(initial));
  write(join(dir, 'patch.json'), patch);
  await rust('patch');
  const saved = read(file);
  assert.deepEqual(saved, applyConfigPatch(structuredClone(initial), patch));
  assert.equal(fs.readFileSync(join(dir, 'saved-revision'), 'utf8'), revision(saved));
  patchGlobalConfig({ routing: { mode: 'off' } }, { expectedRoutingRevision: revision(saved) });
  const before = fs.readFileSync(file);
  await rust('expired');
  assert.deepEqual(fs.readFileSync(file), before);
  console.log('config.json: JS revision accepted, sparse patch matched JS, stale draft unchanged');
}

const executable = build();
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(join(base, 'p4-02-'));
try {
  process.env.BRAID_HOME = dir;
  process.env.BRAID_CONFIG_DIR = dir;
  for (const [id, fake] of Object.entries(FAKE_FILES))
    process.env[`${id.toUpperCase()}_BIN`] = fake;
  const rust = async (action) => {
    const env = { ...process.env, P4_STORE_FIXTURE: basename(dir), P4_STORE_ACTION: action };
    const { stdout } = await run(executable, args, { ...options, env });
    assert.match(stdout, /1 passed/);
  };
  await jobs(dir, rust);
  await budget(dir, rust);
  await config(dir, rust);
  assert.ok(!fs.readdirSync(dir).some((n) => /\.lock(?:\.|$)|\.tmp-/.test(n)));
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
