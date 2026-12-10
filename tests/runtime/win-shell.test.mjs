import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPromptEnvelope } from '../../src/envelope.mjs';
import { dispatchJobCallbacks } from '../../src/job-callbacks.mjs';
import { runWorkspaceVerification } from '../../src/verify-runner.mjs';
import {
  buildDelegationShellEnv,
  resolveShellOption,
  resolveWindowsGitBash,
} from '../../src/win-shell.mjs';
import { withTempWorkspace } from '../helpers/sidebar.mjs';
import { rmTree, WIN_ONLY } from '../helpers/windows.mjs';

const win = (env, existsSync, spawnSync = () => ({ status: 1, stdout: '' })) =>
  resolveWindowsGitBash({ platform: 'win32', env, existsSync, spawnSync });

const existsOnly = (files) => (target) => files.includes(target);

const bash = (...parts) => path.join('C:', ...parts, 'bash.exe');
const gitDir = (...parts) => path.join('C:', 'Git', ...parts);

test('non-Windows never resolves Git Bash and leaves the env untouched', () => {
  const env = { SHELL: '/bin/zsh', PATH: '/usr/local/bin:/usr/bin' };
  assert.equal(
    resolveWindowsGitBash({
      platform: 'darwin',
      env,
      existsSync: () => true,
      spawnSync: () => ({}),
    }),
    null
  );
  assert.equal(
    resolveWindowsGitBash({
      platform: 'linux',
      env,
      existsSync: () => true,
      spawnSync: () => ({}),
    }),
    null
  );
  assert.equal(resolveShellOption({ platform: 'linux', env, existsSync: () => true }), true);
  assert.equal(buildDelegationShellEnv(env, { bashPath: null }), env);
});

test('BRAID_WINDOWS_SHELL=default opts out of the whole probe', () => {
  const env = { BRAID_WINDOWS_SHELL: ' Default ', BRAID_GIT_BASH: bash('gb') };
  assert.equal(win(env, existsOnly([bash('gb')])), null);
  assert.equal(resolveShellOption({ platform: 'win32', env, existsSync: () => true }), true);
});

test('a custom baseEnv is probed on its own, never through the process.env cache', () => {
  const baseEnv = {
    BRAID_WINDOWS_SHELL: 'default',
    SHELL: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    Path: path.join('C:', 'Windows'),
  };
  const snapshot = { ...baseEnv };
  assert.equal(buildDelegationShellEnv(baseEnv), baseEnv);
  assert.deepEqual(baseEnv, snapshot, 'the caller env is never modified in place');
});

test('a quoted Windows PATH entry still finds git.exe', () => {
  const pathBash = gitDir('bin', 'bash.exe');
  const pathGitExe = gitDir('cmd', 'git.exe');
  const env = { SHELL: '', PATH: `"${gitDir('cmd')}"` };
  assert.equal(win(env, existsOnly([pathBash, pathGitExe])), pathBash);
});

test('a drive-letter PATH with `;` separators scans on any host OS', () => {
  const pathBash = gitDir('bin', 'bash.exe');
  const pathGitExe = gitDir('cmd', 'git.exe');
  const env = { SHELL: '', PATH: [path.join('C:', 'Other', 'bin'), gitDir('cmd')].join(';') };
  assert.equal(win(env, existsOnly([pathBash, pathGitExe])), pathBash);
});

test('probe priority: env vars, bash SHELL, PATH git.exe, where.exe, common paths', () => {
  const gbBash = bash('gb');
  const ccBash = bash('cc');
  const shellBash = bash('sh');
  const pathBash = gitDir('bin', 'bash.exe');
  const pathGitExe = gitDir('cmd', 'git.exe');
  const whereRoot = path.join('C:', 'WhereGit');
  const whereBash = path.join(whereRoot, 'bin', 'bash.exe');
  const programFilesBash = path.join('C:', 'PF', 'Git', 'bin', 'bash.exe');
  const env = {
    BRAID_GIT_BASH: gbBash,
    CLAUDE_CODE_GIT_BASH_PATH: ccBash,
    SHELL: shellBash,
    PATH: gitDir('cmd'),
    ProgramFiles: path.join('C:', 'PF'),
    LOCALAPPDATA: path.join('C:', 'local'),
  };
  const all = [gbBash, ccBash, shellBash, pathBash, pathGitExe, whereBash, programFilesBash];
  const noEnvBash = { ...env, BRAID_GIT_BASH: '', CLAUDE_CODE_GIT_BASH_PATH: '' };

  assert.equal(win(env, existsOnly(all)), gbBash);
  assert.equal(win({ ...env, BRAID_GIT_BASH: '' }, existsOnly(all)), ccBash);
  assert.equal(win(noEnvBash, existsOnly(all)), shellBash);
  // A non-bash SHELL is ignored; the PATH scan derives bash from git.exe.
  assert.equal(win({ ...noEnvBash, SHELL: 'C:\\Windows\\pwsh.exe' }, existsOnly(all)), pathBash);
  // PATH miss falls back to `where.exe`, and its git.exe is used the same way.
  const whereGit = () => ({ status: 0, stdout: `${path.join(whereRoot, 'cmd', 'git.exe')}\r\n` });
  assert.equal(
    win({ ...noEnvBash, SHELL: '', PATH: path.join('C:', 'Windows') }, existsOnly(all), whereGit),
    whereBash
  );
  // Neither PATH nor where.exe: the common install locations are last.
  assert.equal(
    win({ ...noEnvBash, SHELL: '', PATH: '' }, existsOnly([programFilesBash])),
    programFilesBash
  );
  assert.equal(win({ ...noEnvBash, SHELL: '', PATH: '' }, existsOnly([])), null);
});

test('delegated env points SHELL at Git Bash and appends Git dirs once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-gitshell-'));
  try {
    const bashPath = path.join(root, 'bin', 'bash.exe');
    const binDir = path.join(root, 'bin');
    const usrBin = path.join(root, 'usr', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(usrBin, { recursive: true });
    fs.writeFileSync(bashPath, '');

    const basePath = path.join('C:', 'Windows');
    const base = { SHELL: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' };
    base.Path = basePath;
    const out = buildDelegationShellEnv(base, { bashPath });
    assert.equal(out.SHELL, bashPath);
    assert.equal(out.CLAUDE_CODE_GIT_BASH_PATH, bashPath);
    assert.equal(out.BRAID_GIT_BASH, bashPath);
    assert.equal(base.SHELL, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(base.CLAUDE_CODE_GIT_BASH_PATH, undefined);
    // The existing `Path` spelling wins; no duplicate `PATH` key is introduced.
    assert.equal(Object.hasOwn(out, 'PATH'), false);
    assert.equal(out.Path, [basePath, binDir, usrBin].join(path.delimiter));

    const alreadyThere = [binDir, usrBin, binDir].join(path.delimiter);
    assert.equal(buildDelegationShellEnv({ Path: alreadyThere }, { bashPath }).Path, alreadyThere);
    const upper = buildDelegationShellEnv({ PATH: basePath }, { bashPath });
    assert.equal(upper.PATH, [basePath, binDir, usrBin].join(path.delimiter));
    assert.equal(Object.hasOwn(upper, 'Path'), false);

    // A shell the user deliberately pointed at bash/sh is preserved.
    const custom = buildDelegationShellEnv({ SHELL: '/opt/custom/bin/bash' }, { bashPath });
    assert.equal(custom.SHELL, '/opt/custom/bin/bash');

    for (const shell of [
      'cmd.exe',
      'C:\\Windows\\system32\\cmd.exe',
      'pwsh.exe',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      '',
    ]) {
      assert.equal(buildDelegationShellEnv({ SHELL: shell }, { bashPath }).SHELL, bashPath, shell);
    }
  } finally {
    rmTree(root);
  }
});

test('the envelope only adds the Git Bash line for a real first delegation', () => {
  const base = { cwd: 'C:\\work', branch: 'main', readonly: false };
  const header = buildPromptEnvelope({ ...base, windowsGitBash: 'C:\\Git\\bin\\bash.exe' }).header;
  assert.ok(
    header.includes(
      '- Shell (Windows): Default to Git Bash (`C:\\Git\\bin\\bash.exe`, POSIX syntax) for shell ' +
        'commands; do not use PowerShell unless Windows-only APIs are explicitly required.'
    ),
    header
  );
  assert.doesNotMatch(buildPromptEnvelope(base).header, /Git Bash/u);
  assert.equal(
    buildPromptEnvelope({ ...base, raw: true, windowsGitBash: 'C:\\x\\bash.exe' }).header,
    ''
  );
  assert.doesNotMatch(
    buildPromptEnvelope({ ...base, isContinuation: true, windowsGitBash: 'C:\\x\\bash.exe' })
      .header,
    /Git Bash/u
  );
});

test(
  'verify and local callbacks run POSIX commands through Git Bash',
  { ...WIN_ONLY, skip: WIN_ONLY.skip || !resolveWindowsGitBash() },
  async () => {
    await withTempWorkspace(async ({ repo }) => {
      const verification = runWorkspaceVerification({
        command: 'printf ok && true',
        cwd: repo,
      });
      assert.equal(verification.exit_code, 0, verification.stdout_tail);
      assert.equal(verification.ok, true);
      assert.equal(verification.stdout_tail, 'ok');

      const job = { id: 'cb-posix', target: 'codex', status: 'done', cwd: repo };
      const receipts = await dispatchJobCallbacks(job, {
        config: { callbacks: { command: 'printf ok && true', events: ['done'] } },
      });
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].status, 'delivered', receipts[0].error);
      assert.equal(receipts[0].exit_code, 0);
    });
  }
);
