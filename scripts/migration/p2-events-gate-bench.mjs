// Alternating JS vs Rust release benchmark for the P2 hard-gate criteria.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const MiB = 1024 ** 2;
const turnBytes = 4096;
const quick = process.argv.includes('--quick');
const allDrivers = process.argv.includes('--all-drivers');
const jsonOut = process.argv.includes('--json');
const warmup = quick ? 1 : 3;
const runs = quick ? 2 : 20;
const count = warmup + runs;

async function loadP0Helpers() {
  const source = fs.readFileSync(new URL('./p0-events-bench.mjs', import.meta.url), 'utf8');
  const end = source.indexOf('async function worker(');
  assert.ok(end > 0, 'Cannot locate worker() boundary in p0-events-bench.mjs');
  const code =
    source.slice(0, end) + '\nexport { generate, verify, measureHot, drivers, turnBytes, MiB };';
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

async function runWorker(backend, file, driver, turns, hot) {
  const p0 = await loadP0Helpers();
  const bootMs = performance.now();
  const { readJobEventTimeline: read } = await import('../../src/job-events-stream.mjs');
  const { getNativeCoreStatus } = await import('../../src/native-core.mjs');
  const start = performance.now();
  const result = read(file, { mode: backend });
  const firstMs = performance.now() - start;
  assert.equal(getNativeCoreStatus().backend, backend, `Expected backend=${backend}`);
  const rssKiB = process.memoryUsage().rss / 1024;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  process.send({ bootMs, loadMs: start - bootMs, firstMs, peakMiB, rssKiB });
  if (process.platform === 'win32') assert.ok(peakMiB * 1024 >= rssKiB);
  p0.verify(result, turns, turns * turnBytes);
  if (hot) {
    const readWithBackend = (f, opts = {}) => read(f, { ...opts, mode: backend });
    const hotRes = p0.measureHot(readWithBackend, file, driver, turns);
    assert.equal(getNativeCoreStatus().backend, backend);
    process.send(hotRes);
  }
}

function spawnSample(backend, { file, driver, turns }, samples, hot) {
  const args = ['--worker', backend, file, driver, String(turns)];
  if (quick) args.push('--quick');
  if (hot) args.push('--hot');
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = fork(process.argv[1], args, {
      windowsHide: true,
      execArgv: [],
      env: { ...process.env, BRAID_CORE_BACKEND: backend },
    });
    child.on('message', (data) => {
      if (data.hitMs) {
        Object.assign(samples, data);
        return;
      }
      data.totalMs = performance.now() - start;
      data.mibPerSec = (turns * turnBytes * 1000) / MiB / data.firstMs;
      for (const [key, value] of Object.entries(data)) (samples[key] ??= []).push(value);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${backend}/${driver}/${turns}: worker exited ${signal || code}`));
    });
  });
}

function summarize(samples) {
  const stats = {};
  for (const [key, values] of Object.entries(samples)) {
    assert.equal(values.length, count, `Sample length mismatch for ${key}`);
    const sorted = values.slice(warmup).sort((a, b) => a - b);
    stats[key] = {
      p50: (sorted[runs / 2 - 1] + sorted[runs / 2]) / 2,
      p90: sorted[Math.ceil(0.9 * runs) - 1],
      max: sorted.at(-1),
    };
  }
  return stats;
}

function capP90(jsP90) {
  return jsP90 + Math.max(0.1 * jsP90, 0.1);
}

function evaluateGates(results) {
  const checks = [];
  for (const item of results) {
    const { name, bytes, js, rust } = item;
    if (bytes >= 50 * MiB) {
      const speedup = rust.stats.mibPerSec.p50 / js.stats.mibPerSec.p50;
      const rssRatio = rust.stats.peakMiB.p50 / js.stats.peakMiB.p50;
      const rMib = rust.stats.mibPerSec.p50.toFixed(2);
      const jMib = js.stats.mibPerSec.p50.toFixed(2);
      const rRss = rust.stats.peakMiB.p50.toFixed(2);
      const jRss = js.stats.peakMiB.p50.toFixed(2);
      checks.push({
        case: name,
        metric: 'throughput_2x',
        pass: speedup >= 2.0,
        detail: `${rMib} / ${jMib} = ${speedup.toFixed(2)}x (>= 2.00x)`,
      });
      checks.push({
        case: name,
        metric: 'rss_drop_40pct',
        pass: rssRatio <= 0.6,
        detail: `${rRss} / ${jRss} = ${(rssRatio * 100).toFixed(1)}% (<= 60.0%)`,
      });
      checks.push({
        case: name,
        metric: 'totalMs_p90',
        pass: rust.stats.totalMs.p90 <= js.stats.totalMs.p90,
        detail: `${rust.stats.totalMs.p90.toFixed(2)} <= ${js.stats.totalMs.p90.toFixed(2)} ms`,
      });
    } else {
      const limit = capP90(js.stats.firstMs.p90);
      checks.push({
        case: name,
        metric: 'small_firstMs_p90',
        pass: rust.stats.firstMs.p90 <= limit,
        detail: `${rust.stats.firstMs.p90.toFixed(3)} <= ${limit.toFixed(3)} ms`,
      });
    }
    for (const hotKey of ['hitMs', 'offsetMs', 'refreshMs']) {
      const limit = capP90(js.stats[hotKey].p90);
      checks.push({
        case: name,
        metric: `${hotKey}_p90`,
        pass: rust.stats[hotKey].p90 <= limit,
        detail: `${rust.stats[hotKey].p90.toFixed(4)} <= ${limit.toFixed(4)} ms`,
      });
    }
  }
  return { allPass: checks.every((c) => c.pass), checks };
}

async function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const addon = join(root, 'rust', 'target', 'release', 'braid_node.node');
  assert.ok(fs.existsSync(addon), `Missing release addon: ${addon}`);
  const p0 = await loadP0Helpers();
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'braid-p2-gate-'));
  process.env.BRAID_HOME = dir;
  process.env.BRAID_CONFIG_DIR = dir;
  try {
    const driverList = allDrivers ? [...p0.drivers, 'mix'] : ['mix'];
    const cases = [];
    for (const bytes of [60 * 1024, 50 * MiB, 100 * MiB]) {
      for (const driver of driverList) {
        const size = bytes < MiB ? '60KiB' : `${bytes / MiB}MiB`;
        const name = `${size}/${driver}`;
        const fileJs = join(dir, `${size}-${driver}-js.jsonl`);
        const fileRust = join(dir, `${size}-${driver}-rust.jsonl`);
        const turns = bytes / turnBytes;
        p0.generate({ file: fileJs, driver, turns });
        fs.copyFileSync(fileJs, fileRust);
        cases.push({
          name,
          bytes,
          driver,
          turns,
          js: { file: fileJs, samples: {} },
          rust: { file: fileRust, samples: {} },
        });
      }
    }
    for (let round = 0; round < count; round++) {
      const order = round % 2 ? [...cases].reverse() : cases;
      const hot = round + 1 === count;
      for (const c of order) {
        const pair = round % 2 === 0 ? ['js', 'rust'] : ['rust', 'js'];
        for (const backend of pair) {
          await spawnSample(
            backend,
            { file: c[backend].file, driver: c.driver, turns: c.turns },
            c[backend].samples,
            hot
          );
        }
      }
    }
    const results = cases.map((c) => ({
      name: c.name,
      bytes: c.bytes,
      js: { stats: summarize(c.js.samples), samples: c.js.samples },
      rust: { stats: summarize(c.rust.samples), samples: c.rust.samples },
    }));
    const gate = evaluateGates(results);
    if (jsonOut) {
      console.log(JSON.stringify({ warmup, runs, gate, results }, null, 2));
    } else {
      console.log(`P2 Gate Bench (warmup=${warmup}, runs=${runs}, allPass=${gate.allPass})`);
      for (const item of results) {
        const j = item.js.stats;
        const r = item.rust.stats;
        const firstLine = `${item.name}: firstMs p50 ${j.firstMs.p50.toFixed(2)}`;
        console.log(
          `${firstLine} -> ${r.firstMs.p50.toFixed(2)} ms | ` +
            `MiB/s p50 ${j.mibPerSec.p50.toFixed(2)} -> ${r.mibPerSec.p50.toFixed(2)} | ` +
            `peakMiB p50 ${j.peakMiB.p50.toFixed(2)} -> ${r.peakMiB.p50.toFixed(2)} | ` +
            `totalMs p90 ${j.totalMs.p90.toFixed(2)} -> ${r.totalMs.p90.toFixed(2)} | ` +
            `hit p90 ${j.hitMs.p90.toFixed(4)} -> ${r.hitMs.p90.toFixed(4)} | ` +
            `offset p90 ${j.offsetMs.p90.toFixed(4)} -> ${r.offsetMs.p90.toFixed(4)} | ` +
            `refresh p90 ${j.refreshMs.p90.toFixed(4)} -> ${r.refreshMs.p90.toFixed(4)}`
        );
      }
      for (const chk of gate.checks) {
        console.log(`  [${chk.pass ? 'PASS' : 'FAIL'}] ${chk.case} ${chk.metric}: ${chk.detail}`);
      }
    }
    if (!gate.allPass) process.exitCode = 2;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (process.send && process.argv[2] === '--worker') {
  const [, , , backend, file, driver, turns] = process.argv;
  await runWorker(backend, file, driver, Number(turns), process.argv.includes('--hot'));
} else {
  await main();
}
