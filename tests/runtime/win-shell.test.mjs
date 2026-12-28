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
import { buildChildEnv, FAKE_FILES, rmTree, runBraid, WIN_ONLY } from '../helpers/windows.mjs';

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
  // PATH miss falls back to `where.exe` with the caller env so process.env.PATH never leaks.
  let whereCall = null;
  const whereEnv = { ...noEnvBash, SHELL: '', PATH: path.join('C:', 'Windows') };
  const whereGit = (cmd, args, opts) => {
    whereCall = { cmd, args, opts };
    return { status: 0, stdout: `${path.join(whereRoot, 'cmd', 'git.exe')}\r\n` };
  };
  assert.equal(win(whereEnv, existsOnly(all), whereGit), whereBash);
  assert.equal(whereCall?.cmd, 'where.exe');
  assert.deepEqual(whereCall?.args, ['git']);
  assert.equal(whereCall?.opts?.env, whereEnv);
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

test('07-7: shell hints follow the target, independently of the DSH child env', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const bashPath = path.join(home, 'portable', 'bin', 'bash.exe');
    fs.mkdirSync(path.dirname(bashPath), { recursive: true });
    fs.writeFileSync(bashPath, '');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ ui: { responseLanguage: 'zh' } })
    );
    const capture = path.join(home, 'dsh.json');
    const env = {
      ...Object.fromEntries(
        Object.entries(FAKE_FILES).map(([id, file]) => [id.toUpperCase() + '_BIN', file])
      ),
      BRAID_HOME: home,
      BRAID_CONFIG_DIR: home,
      BRAID_CONFIG: '',
      BRAID_NO_UPDATE_CHECK: '1',
      DSH_HOME: path.join(home, 'dsh'),
      FAKE_DSH_CAPTURE: capture,
      BRAID_WINDOWS_SHELL: '',
      BRAID_GIT_BASH: bashPath,
      CLAUDE_CODE_GIT_BASH_PATH: '',
      SHELL: 'pwsh.exe',
      BRAID_FLOW_ID: 'shell-flow',
      BRAID_ROUTING_DEPTH: '2',
    };
    const cli = (args, overrides = {}) => {
      const result = runBraid(args, { cwd: repo, env: buildChildEnv({ ...env, ...overrides }) });
      assert.equal(result.code, 0, result.stderr || result.stdout);
      return result.stdout;
    };
    const send = (args) => {
      const job = JSON.parse(cli([...args, '--json']));
      const output = cli(['wait', job.job_id, '--timeout', '30s']);
      return { ...job, output };
    };
    const win32 = process.platform === 'win32';
    const readCapture = () => JSON.parse(fs.readFileSync(capture, 'utf8'));
    const readChild = (job) => {
      const child = readCapture();
      assert.equal(child.depth, '3');
      assert.equal(child.flow, 'shell-flow');
      if (job) assert.equal(child.parent, job.job_id);
      assert.equal(child.bash, bashPath);
      assert.equal(child.shell, win32 ? bashPath : 'pwsh.exe');
      assert.equal(child.claudeBash, win32 ? bashPath : '');
      assert.equal(child.path.split(path.delimiter).includes(path.dirname(bashPath)), win32);
      return child.stdin;
    };

    const prompt = 'Use POSIX explicitly for this task.';
    const first = send([
      'send',
      '--to',
      'dsh',
      '--caller-host',
      'codex',
      '--readonly',
      '--restricted',
      '--prompt',
      prompt,
    ]);
    assert.match(first.output, /perm=read-only approval=never resumed=false/u);
    const stdin = readChild(first);
    assert.match(stdin, /Workspace: .*git branch:/u);
    assert.match(stdin, /Access mode: READ-ONLY/u);
    assert.match(stdin, /Safety guardrails/u);
    assert.match(stdin, /Response language: .*Simplified Chinese/u);
    assert.doesNotMatch(stdin, /Shell \(Windows\)|Default to Git Bash|PowerShell|pwsh/iu);
    assert.ok(stdin.endsWith('[Task]\n' + prompt));

    const next = send(['continue', first.job_id, '--prompt', 'Follow up']);
    assert.match(
      next.output,
      /perm=read-only approval=never resumed=true session=dsh-session-888/u
    );
    const followup = readChild(next);
    assert.match(followup, /^\[braid follow-up \| mode: readonly/u);
    assert.doesNotMatch(followup, /Git Bash/u);
    assert.ok(followup.endsWith('Follow up'));

    const raw = send(['send', '--to', 'dsh', '--raw', '--prompt', prompt]);
    assert.equal(readChild(raw), prompt);
    const ask = ['ask', '--to', 'dsh', '--restricted', '--prompt', 'Ask directly'];
    // 只在临时 PATH 中切换 pwsh 的可见性，假驱动不实际调用 Shell。
    assert.match(cli(ask, { PATH: home }), /perm=read-only approval=never/u);
    assert.equal(readChild(), 'Ask directly');
    fs.writeFileSync(path.join(home, 'pwsh.exe'), '');
    cli(ask, { PATH: home });
    assert.equal(readChild(), 'Ask directly');
    cli(ask, {
      PATH: home,
      BRAID_GIT_BASH: '',
      ProgramFiles: home,
      'ProgramFiles(x86)': home,
      ProgramW6432: home,
      LOCALAPPDATA: home,
    });
    const noBash = readCapture();
    assert.equal(noBash.shell, 'pwsh.exe');
    assert.equal(noBash.path, home);
    assert.equal(noBash.claudeBash, '');
    cli(ask, {
      BRAID_WINDOWS_SHELL: 'default',
      SHELL: 'custom',
      CLAUDE_CODE_GIT_BASH_PATH: 'explicit',
    });
    const explicit = readCapture();
    assert.equal(explicit.shell, 'custom');
    assert.equal(explicit.claudeBash, 'explicit');
    assert.equal(explicit.bash, bashPath);
    assert.equal(explicit.path, process.env.PATH);

    const other = send(['send', '--to', 'codex', '--caller-host', 'dsh', '--prompt', 'Check']);
    assert.equal(other.output.includes('Shell (Windows): Default to Git Bash'), win32);
  });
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
