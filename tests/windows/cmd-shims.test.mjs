import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildChildEnv,
  createCmdShimFixture,
  FAKE_FILES,
  rmTree,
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
  'win32 .cmd shims: install --host codex registers marketplace via codex.cmd without EINVAL',
  WIN_ONLY,
  () => {
    const fx = createCmdShimFixture('braid-win-reg-');
    try {
      fx.env.HOME = fx.home;
      const res = runBraid(['install', '--host', 'codex', '--json'], {
        cwd: fx.repo,
        env: fx.env,
      });
      assert.equal(res.code, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.doesNotMatch(res.stderr, /EINVAL/u);
      const parsed = JSON.parse(res.stdout);
      const result = parsed.results.find((item) => item.host === 'codex');
      assert.ok(result, JSON.stringify(parsed.results));
      assert.equal(result.registration_status, 'registered');
      assert.equal(
        parsed.discovered.codex.installed,
        true,
        JSON.stringify(parsed.discovered.codex)
      );
    } finally {
      rmTree(fx.root);
    }
  }
);

test(
  'win32 fallback discovery: doctor finds %APPDATA%\\npm and .local\\bin shims',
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
      const res = runBraid(['doctor', '--check', '--offline', '--json'], {
        cwd: root,
        env,
      });
      let discovered;
      try {
        discovered = JSON.parse(res.stdout);
      } catch {
        assert.fail(`doctor did not return JSON: stderr=${res.stderr}\nstdout=${res.stdout}`);
      }
      assert.equal(
        discovered.targets.codex.installed,
        true,
        JSON.stringify(discovered.targets.codex)
      );
      assert.equal(path.resolve(discovered.targets.codex.binary), path.resolve(codexShim));
      assert.equal(
        discovered.targets.claude.installed,
        true,
        JSON.stringify(discovered.targets.claude)
      );
      assert.equal(path.resolve(discovered.targets.claude.binary), path.resolve(claudeShim));
    } finally {
      rmTree(root);
    }
  }
);
