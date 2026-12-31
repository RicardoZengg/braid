import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR, SRC_DIR } from '../helpers/paths.mjs';
import { buildChildEnv, rmTree, runBraid } from '../helpers/windows.mjs';
import {
  durationToMs,
  JOB_EXIT_CODES,
  main,
  parseCliArgs,
  repoRoot,
  workspaceStateDir,
} from '../../src/cli.mjs';

const CLI_SRC = path.join(SRC_DIR, 'cli.mjs');
const BIN_SRC = path.join(ROOT_DIR, 'bin', 'braid.mjs');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');
const PKG_VERSION = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')).version;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('public exports keep their documented shape and behavior', () => {
  for (const fn of [main, parseCliArgs, repoRoot, workspaceStateDir, durationToMs]) {
    assert.equal(typeof fn, 'function');
  }
  assert.deepEqual(JOB_EXIT_CODES, {
    done: 0,
    running: 2,
    error: 3,
    crashed: 3,
    canceled: 4,
    attention: 5,
  });
  assert.equal(durationToMs('1s'), 1000);
  assert.equal(durationToMs('250ms'), 250);
  assert.equal(durationToMs(1500), 1500);
  assert.ok(Number.isNaN(durationToMs('soon')));

  assert.deepEqual(parseCliArgs(['--version']), { subcmd: null, opts: { _: [], version: true } });
  const send = parseCliArgs(['send', '--to', 'codex', '--prompt', 'hi', '--readonly']);
  assert.equal(send.subcmd, 'send');
  assert.equal(send.opts.to, 'codex');
  assert.equal(send.opts.prompt, 'hi');
  assert.equal(send.opts.readonly, true);
});

test('repoRoot and workspaceStateDir resolve the out-of-tree state dir', () => {
  const home = makeTempDir('braid-lazy-home-');
  const repo = makeTempDir('braid-lazy-repo-');
  const prevHome = process.env.BRAID_HOME;
  process.env.BRAID_HOME = home;
  try {
    const resolved = path.resolve(repoRoot(ROOT_DIR)).toLowerCase();
    assert.equal(resolved, path.resolve(ROOT_DIR).toLowerCase());

    const stateDir = workspaceStateDir(repo);
    assert.ok(fs.existsSync(path.join(stateDir, 'jobs')), 'state dir must expose a jobs dir');
    assert.ok(stateDir.startsWith(path.join(home, 'trajectories')), stateDir);
  } finally {
    if (prevHome === undefined) delete process.env.BRAID_HOME;
    else process.env.BRAID_HOME = prevHome;
    rmTree(home);
    rmTree(repo);
  }
});

test('JS entrypoints keep native dispatch thin and never load retired backend modules', () => {
  const cliSource = fs.readFileSync(CLI_SRC, 'utf8');
  const binSource = fs.readFileSync(BIN_SRC, 'utf8');
  const retired = /['"](?:\.\/|\.\.\/src\/)(?:commands\/|batch-wait\.mjs|job-store\.mjs)/u;
  assert.equal(retired.test(cliSource), false, 'cli.mjs must not reference retired JS modules');
  assert.equal(
    retired.test(binSource),
    false,
    'bin/braid.mjs must not reference retired JS modules'
  );
  assert.ok(
    cliSource.includes("await import('./flow/worker-host.mjs')"),
    'cli.mjs must import the flow worker host lazily'
  );
  assert.ok(
    binSource.includes("await import('../src/flow/worker-host.mjs')"),
    'bin/braid.mjs must import the flow worker host lazily'
  );
  assert.match(cliSource, /resolveNativeBraidBin\(\)/u);
  assert.match(cliSource, /spawnSync\(native, argv/u);
  assert.match(binSource, /spawnSync\(native, process\.argv\.slice\(2\)/u);
});

test('--version prints the package version and nothing else', () => {
  const home = makeTempDir('braid-lazy-home-');
  const env = buildChildEnv({
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_NO_UPDATE_CHECK: '1',
  });
  try {
    const res = runBraid(['--version'], { cwd: ROOT_DIR, env });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.stdout, `braid ${PKG_VERSION}\n`);
    assert.equal(res.stderr, '');
  } finally {
    rmTree(home);
  }
});

test('--help prints the usage contract', () => {
  const home = makeTempDir('braid-lazy-home-');
  const env = buildChildEnv({
    BRAID_HOME: home,
    BRAID_CONFIG_DIR: home,
    BRAID_NO_UPDATE_CHECK: '1',
  });
  try {
    const res = runBraid(['--help'], { cwd: ROOT_DIR, env });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(res.stdout.startsWith(`braid v${PKG_VERSION} — `), res.stdout.split('\n')[0]);
    assert.ok(res.stdout.includes('Usage:'));
    assert.ok(res.stdout.includes('braid send --to <agy|codex|claude|dsh|grok>'));
    assert.ok(res.stdout.includes('Exit codes for `wait` / `--wait` / `status <id>`:'));
  } finally {
    rmTree(home);
  }
});

test('dynamic dispatch routes representative subcommands', () => {
  const home = makeTempDir('braid-lazy-home-');
  const repo = makeTempDir('braid-lazy-repo-');
  const env = buildChildEnv({ BRAID_HOME: home, BRAID_CONFIG_DIR: home });
  try {
    const status = runBraid(['status'], { cwd: repo, env });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(status.stdout, 'No braid jobs recorded in this repository.\n');

    const config = runBraid(['config', '--json'], { cwd: repo, env });
    assert.equal(config.code, 0, config.stderr);
    assert.equal(JSON.parse(config.stdout).home_dir, home);

    const unknown = runBraid(['not-a-braid-command'], { cwd: repo, env });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown subcommand "not-a-braid-command"/);
  } finally {
    rmTree(home);
    rmTree(repo);
  }
});
