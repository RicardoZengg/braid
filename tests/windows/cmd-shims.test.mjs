import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installForCodexHost } from '../../src/installer.mjs';
import { buildSpawnCommand } from '../../src/targets.mjs';
import {
  buildChildEnv,
  createCmdShimFixture,
  FAKE_FILES,
  MCP_SERVER,
  rmTree,
  ROOT_DIR,
  runBraid,
  TARGET_BIN_ENV_VARS,
  WIN_ONLY,
  writeNpmCmdShim,
} from '../helpers/windows.mjs';

const promptText = [
  'Line 1: "double quotes" & ampersand | pipe',
  'Line 2: literal %OS% must stay unexpanded',
  'Line 3: trailing sentinel END_HOSTILE',
].join('\n');

test('win32 preserves explicit executable and Node script entries and argument order', () => {
  const args = ['--flag', '', 'a "quoted" value', 'a b\\', '&', '|', '%OS%'];
  for (const ext of ['exe', 'js', 'cjs', 'mjs']) {
    const binary = 'C:\\chosen install\\tool.' + ext;
    assert.deepEqual(buildSpawnCommand(binary, args, 'win32'), {
      cmd: ext === 'exe' ? binary : process.execPath,
      args: ext === 'exe' ? args : [binary, ...args],
      windowsVerbatimArguments: false,
    });
  }
});

function createProbe(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid shim '));
  t.after(() => rmTree(root));
  const cwd = path.join(root, 'work dir');
  fs.mkdirSync(cwd);
  const env = buildChildEnv(
    { PATH: path.dirname(process.execPath), PATHEXT: '.COM;.EXE;.BAT;.CMD;.JS;.WSF' },
    ['BRAID_07_MARKER', 'NoDefaultCurrentDirectoryInExePath']
  );
  const script = path.join(root, 'probe.mjs');
  fs.writeFileSync(
    script,
    [
      "import fs from 'node:fs';",
      'console.log(JSON.stringify({',
      '  ppid: process.ppid, exe: process.execPath, cwd: process.cwd(),',
      '  argv: process.argv.slice(1),',
      '  path: process.env.PATH, ext: process.env.PATHEXT, marker: process.env.BRAID_07_MARKER,',
      "  input: fs.readFileSync(0, 'utf8'),",
      '}));',
      'process.exitCode = 37;',
    ].join('\n')
  );
  const shim = writeNpmCmdShim(root, 'dsh', 'probe.mjs');
  return { root, cwd, env, script, shim };
}

function compareWithBatch(fx, { direct = false, marker, tail = false } = {}) {
  const { shim, cwd, env, script } = fx;
  const args = ['a b', '', 'a"b', 'end dir\\', '&', '|', '%OS%', 'dir\\%OS%'];
  const raw = String.raw`"a b" "" "a""b" "end dir\\" "&" "|" ""^%"OS"^%"" "dir\\"^%"OS"^%""`;
  const cmd = process.env.ComSpec || 'cmd.exe';
  const original = {
    cmd,
    args: ['/d', '/s', '/c', '""' + shim + '" ' + raw + '"'],
    windowsVerbatimArguments: true,
  };
  const launch = buildSpawnCommand(shim, args, 'win32', env, cwd);
  function run(command, isDirect) {
    const result = spawnSync(command.cmd, command.args, {
      cwd,
      env,
      input: promptText,
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
    assert.equal(result.status, 37, result.stderr);
    const { ppid, ...probe } = JSON.parse(result.stdout);
    assert.equal(ppid, isDirect ? process.pid : result.pid);
    assert.deepEqual(probe.argv, [script, ...args]);
    assert.equal(probe.cwd, cwd);
    assert.equal(probe.input, promptText);
    assert.equal(probe.marker, marker);
    if (tail) {
      const log = path.join(cwd, 'tail.log');
      assert.equal(fs.readFileSync(log, 'utf8'), 'once\r\n');
      fs.unlinkSync(log);
    }
    return probe;
  }
  const expected = run(original, false);
  assert.equal(launch.cmd, direct ? process.execPath : cmd);
  assert.equal(launch.windowsVerbatimArguments, !direct);
  if (!direct) assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.deepEqual(run(launch, direct), expected);
  return expected.exe;
}

test('win32 only bypasses a complete equivalent npm shim', WIN_ONLY, (t) => {
  const fx = createProbe(t);
  const standard = fs.readFileSync(fx.shim, 'utf8');
  compareWithBatch(fx, { direct: true });
  fs.writeFileSync(fx.shim, '@set "BRAID_07_MARKER=1"\r\n' + standard);
  compareWithBatch(fx, { marker: '1' });
  fs.writeFileSync(fx.shim, standard.replace('"%_prog%"', 'set PATHEXT=.EXE& "%_prog%"'));
  compareWithBatch(fx);
  fs.writeFileSync(fx.shim, standard + '@echo extra\r\n');
  compareWithBatch(fx);
  fs.writeFileSync(fx.shim, standard.padEnd(4096, ' ') + '\r\n@echo extra\r\n');
  compareWithBatch(fx);
  fs.unlinkSync(fx.script);
  writeNpmCmdShim(fx.root, 'dsh', 'probe.mjs');
  const missing = buildSpawnCommand(fx.shim, [], 'win32', fx.env, fx.cwd);
  assert.equal(missing.windowsVerbatimArguments, true);
});

test(
  'win32 runs custom .bat tail once with literal argv, stdin and original exit code',
  WIN_ONLY,
  (t) => {
    const fx = createProbe(t);
    fx.shim = path.join(fx.root, 'custom tool.bat');
    fs.writeFileSync(
      fx.shim,
      [
        '@set dp0=%~dp0',
        '@node "%dp0%\\probe.mjs" %*',
        '@set "rc=%errorlevel%"',
        '@echo once>>tail.log',
        '@exit /b %rc%',
      ].join('\r\n')
    );
    compareWithBatch(fx, { tail: true });
  }
);

test(
  'win32 preserves the Node selected by the shim directory, child PATH and cwd',
  WIN_ONLY,
  (t) => {
    const fx = createProbe(t);
    const alternate = path.join(fx.root, 'node.exe');
    fs.copyFileSync(process.execPath, alternate);
    assert.equal(compareWithBatch(fx), alternate);
    const dir = path.join(fx.root, 'other node');
    fs.mkdirSync(dir);
    const other = path.join(dir, 'node.exe');
    fs.renameSync(alternate, other);
    const { PATH, ...env } = fx.env;
    assert.equal(compareWithBatch({ ...fx, env: { ...env, Path: dir + ';' + PATH } }), other);
    const local = path.join(fx.cwd, 'node.exe');
    fs.renameSync(other, local);
    assert.equal(compareWithBatch(fx), local);
    const noCwd = { ...fx.env, NoDefaultCurrentDirectoryInExePath: '1' };
    compareWithBatch({ ...fx, env: noCwd }, { direct: true });
    fs.unlinkSync(local);
    const stripped = buildSpawnCommand(fx.shim, [], 'win32', { ...env, PATH: '' }, fx.cwd);
    assert.equal(stripped.windowsVerbatimArguments, true);
  }
);

test(
  'win32 .cmd shims: doctor --check discovers all 5 targets, versions, and contracts',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('braid-win-doc-');
    try {
      const docRes = runBraid(['doctor', '--check', '--offline', '--json'], {
        cwd: fx.repo,
        env: fx.env,
      });
      assert.equal(docRes.code, 0, `doctor stderr=${docRes.stderr}\nstdout=${docRes.stdout}`);
      const parsed = JSON.parse(docRes.stdout);
      assert.equal(parsed.contracts_ok, true, JSON.stringify(parsed.contracts, null, 2));
      for (const id of ['agy', 'codex', 'claude', 'dsh', 'grok']) {
        assert.equal(parsed.targets[id].installed, true, `${id} should be discovered`);
        assert.match(parsed.targets[id].binary, /\.cmd$/i, `${id} should resolve to .cmd shim`);
        assert.ok(parsed.targets[id].version, `${id} version probe should succeed via .cmd shim`);
        assert.equal(parsed.contracts[id]?.ok, true, `${id} --help contract probe should succeed`);
      }
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 .cmd shims: ask and send+wait preserve stdin on all five targets',
  { ...WIN_ONLY, timeout: 180000 },
  () => {
    const fx = createCmdShimFixture('braid-win-cmd-');
    try {
      const dsh = fx.shims.dsh;
      fs.writeFileSync(dsh, '@echo called>>"%~dp0calls.log"\r\n' + fs.readFileSync(dsh, 'utf8'));
      for (const target of Object.keys(FAKE_FILES)) {
        const askRes = runBraid(['ask', '--to', target, '--stdin'], {
          cwd: fx.repo,
          env: fx.env,
          input: promptText,
        });
        assert.equal(askRes.code, 0, target + ' ask failed: ' + askRes.stderr);
        if (target === 'agy') {
          assert.match(askRes.stdout, /^AGY_ASK_OK /);
          assert.ok(askRes.stdout.includes('prompt_len=' + promptText.length), askRes.stdout);
        } else {
          assert.ok(askRes.stdout.includes(promptText), askRes.stdout);
          assert.ok(askRes.stdout.includes(target + '_model='), askRes.stdout);
        }

        const sendRes = runBraid(['send', '--to', target, '--raw', '--stdin', '--json'], {
          cwd: fx.repo,
          env: fx.env,
          input: promptText,
        });
        assert.equal(sendRes.code, 0, `${target} send failed: ${sendRes.stderr}`);
        const { job_id: jobId } = JSON.parse(sendRes.stdout);

        const waitRes = runBraid(['wait', jobId, '--timeout', '30s'], {
          cwd: fx.repo,
          env: fx.env,
        });
        assert.equal(
          waitRes.code,
          0,
          `${target} wait failed (code ${waitRes.code}):\n${waitRes.stdout}\n${waitRes.stderr}`
        );
        assert.ok(waitRes.stdout.includes(promptText), waitRes.stdout);
        assert.ok(
          !waitRes.stdout.includes('Windows_NT'),
          `${target} must not expand %OS% via cmd.exe`
        );
      }
      const calls = fs.readFileSync(path.join(fx.binDir, 'calls.log'), 'utf8');
      assert.equal(calls, 'called\r\ncalled\r\n');
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 .cmd shims: installForCodexHost registers marketplace via codex.cmd without EINVAL',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('braid-win-reg-');
    try {
      const codexPkgRoot = path.join(fx.root, 'codex-pkg');
      const marketRoot = path.join(fx.root, 'codex-market');
      fs.mkdirSync(path.join(codexPkgRoot, 'src', 'mcp'), { recursive: true });
      fs.copyFileSync(MCP_SERVER, path.join(codexPkgRoot, 'src', 'mcp', 'braid-mcp.mjs'));

      const discovered = {
        codex: {
          id: 'codex',
          installed: true,
          binary: fx.shims.codex,
          version: '0.167.2-fake',
          phase: 1,
          driverReady: true,
        },
      };
      const res = installForCodexHost({
        discovered,
        registerWithCodexCli: true,
        packageRoot: codexPkgRoot,
        marketplaceRoot: marketRoot,
      });
      assert.equal(res.registration.attempted, true);
      assert.equal(res.registration.ok, true, JSON.stringify(res.registration, null, 2));
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 fallback discovery: discoverAllTargets finds %APPDATA%\\npm and .local\\bin shims',
  WIN_ONLY,
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-win-fallback-'));
    try {
      const profile = path.join(root, 'profile');
      const appData = path.join(profile, 'AppData', 'Roaming');
      const localAppData = path.join(profile, 'AppData', 'Local');
      const npmBin = path.join(appData, 'npm');
      const localBin = path.join(profile, '.local', 'bin');
      const home = path.join(root, 'braid-home');

      for (const d of [npmBin, localBin, localAppData, home]) {
        fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
      }
      fs.copyFileSync(FAKE_FILES.codex, path.join(npmBin, 'scripts', 'fake-codex.mjs'));
      fs.copyFileSync(FAKE_FILES.claude, path.join(localBin, 'scripts', 'fake-claude.mjs'));
      const codexShim = writeNpmCmdShim(npmBin, 'codex', 'scripts\\fake-codex.mjs');
      const claudeShim = writeNpmCmdShim(localBin, 'claude', 'scripts\\fake-claude.mjs');

      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const targetsUrl = pathToFileURL(path.join(ROOT_DIR, 'src', 'targets.mjs')).href;
      const probeScript =
        `import { discoverAllTargets } from ${JSON.stringify(targetsUrl)};` +
        'process.stdout.write(JSON.stringify(discoverAllTargets()));';

      const env = buildChildEnv(
        {
          USERPROFILE: profile,
          HOME: profile,
          APPDATA: appData,
          LOCALAPPDATA: localAppData,
          BRAID_HOME: home,
          BRAID_CONFIG_DIR: home,
          PATH: `${sysRoot}\\System32;${sysRoot}`,
        },
        [...TARGET_BIN_ENV_VARS, 'HOMEDRIVE', 'HOMEPATH']
      );
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        env,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(res.status, 0, res.stderr);
      const discovered = JSON.parse(res.stdout);
      assert.equal(discovered.codex.installed, true, JSON.stringify(discovered.codex));
      assert.equal(path.resolve(discovered.codex.binary), path.resolve(codexShim));
      assert.equal(discovered.claude.installed, true, JSON.stringify(discovered.claude));
      assert.equal(path.resolve(discovered.claude.binary), path.resolve(claudeShim));
    } finally {
      rmTree(root);
    }
  }
);
