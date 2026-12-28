import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mapAgentSpecs } from './agent-registry.mjs';
import { braidHomeDir, targetsFilePath } from './config.mjs';
import { replaceFile, withStateLock } from './state-lock.mjs';

export {
  BUILTIN_CONFIG,
  CONFIGURABLE_AGENT_IDS,
  TARGET_MODEL_SHORTCUTS,
  assertAgentEnabled,
  braidHomeDir,
  configDir,
  enabledAgentsMap,
  isAgentEnabled,
  targetsFilePath,
  globalConfigFilePath,
  workspaceTrajectoryDir,
  trajectoryConfigFilePath,
  workspaceConfigCandidates,
  loadEffectiveConfig,
  patchGlobalConfig,
  resolveEffectivePermissions,
  ensureDefaultGlobalConfig,
  resolveJobModelAndEffort,
  setGlobalConfigValue,
  writeConfigTemplate,
} from './config.mjs';

export function loadPinnedTargets() {
  try {
    const parsed = JSON.parse(fs.readFileSync(targetsFilePath(), 'utf8'));
    return parsed?.targets && typeof parsed.targets === 'object' ? parsed.targets : {};
  } catch {
    return {};
  }
}

export function savePinnedTargets(targets) {
  const dir = braidHomeDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = targetsFilePath();
  const payload = {
    updated_at: new Date().toISOString(),
    targets,
  };
  withStateLock(`${file}.lock`, () => {
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n');
    replaceFile(tmp, file);
  });
  return file;
}

export const CANDIDATE_SPECS = mapAgentSpecs((spec) => spec.binary);

export function isExecutableFile(filePath, { allowNodeScript = true } = {}) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (allowNodeScript && /\.(mjs|cjs|js)$/i.test(filePath)) return true;
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveWithExts(stem, platform = process.platform) {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const ext of exts) {
    const full = stem + ext;
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function whichBinary(binName, env = process.env, platform = process.platform) {
  const pathEnv = env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, '');
    const found = resolveWithExts(path.join(dir, binName), platform);
    if (found) return found;
  }
  return null;
}

function fallbackCandidates(spec, platform = process.platform) {
  const home = platform === 'win32' ? process.env.USERPROFILE || os.homedir() : os.homedir();
  if (platform !== 'win32') return spec.posixFallbacks(home);
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    ...(spec.winFallbacks ? spec.winFallbacks(home) : []),
    path.join(appData, 'npm', spec.binName),
    path.join(home, '.local', 'bin', spec.binName),
    path.join(localAppData, 'Programs', ...spec.winProgramSubpath),
  ];
}

export function resolveTargetBinary(targetId) {
  const spec = CANDIDATE_SPECS[targetId];
  if (!spec) return null;

  const fromEnv = process.env[spec.envVar];
  if (fromEnv) return fromEnv;

  const fromPath = whichBinary(spec.binName);
  if (fromPath) return fromPath;

  // Fallback for stripped-PATH hosts (GUI sidebars, MCP, detached workers) after PATH lookup.
  const pinned = loadPinnedTargets()[targetId]?.binary;
  if (pinned && isExecutableFile(pinned)) return pinned;

  for (const stem of fallbackCandidates(spec)) {
    const found = resolveWithExts(stem);
    if (found) return found;
  }
  return null;
}

// 仅识别这个完整模板。PATHEXT 的修改在 endLocal 时撤销，其他版本可能在其后再次改写。
const NPM_CMD_PREFIX = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\',
].join('\n');

function shimUsesCurrentNode(dir, env, cwd) {
  const local = path.join(dir, 'node.exe');
  const sameNode = (file) =>
    fs.realpathSync.native(file) === fs.realpathSync.native(process.execPath);
  if (fs.existsSync(local)) return sameNode(local);

  // cmd 按子进程的 cwd、Path 和 PATHEXT 找 node。遇到同名包装或不确定的搜索顺序交回脚本。
  const keys = Object.keys(env).sort();
  const get = (key) => {
    const name = keys.find((entry) => entry.toUpperCase() === key);
    return name && env[name];
  };
  const exts = String(get('PATHEXT') || '')
    .toLowerCase()
    .split(';')
    .filter(Boolean);
  if (!exts.includes('.exe') || !exts.every((ext) => /^\.[a-z0-9]+$/.test(ext))) return false;
  const dirs = String(get('PATH') || '')
    .split(';')
    .filter(Boolean);
  if (get('NODEFAULTCURRENTDIRECTORYINEXEPATH') === undefined) dirs.unshift(cwd);
  for (const entry of dirs) {
    const folder = entry.replace(/^"|"$/g, '');
    if (!path.isAbsolute(folder)) return false;
    for (const ext of exts) {
      const candidate = path.join(folder, 'node' + ext);
      if (fs.existsSync(candidate)) return ext === '.exe' && sameNode(candidate);
    }
  }
  return false;
}

function unwrapNodeCmdShim(binary, platform, env, cwd) {
  let fd;
  try {
    if (platform === 'win32' && !path.isAbsolute(binary)) return null;
    fd = fs.openSync(binary, 'r');
    const { size } = fs.fstatSync(fd);
    if (!size || size > 4096) return null;
    const buf = Buffer.alloc(size);
    if (fs.readSync(fd, buf, 0, size, 0) !== size) return null;
    const text = buf.toString('utf8').replaceAll('\r\n', '\n');
    if (!text.startsWith(NPM_CMD_PREFIX)) return null;
    const match = /^([\w.@+ -][\w.@+ \\/-]*\.(?:mjs|cjs|js))" %\*\n?$/i.exec(
      text.slice(NPM_CMD_PREFIX.length)
    );
    if (!match) return null;
    const dir = path.dirname(binary);
    const scriptPath = path.resolve(dir, match[1].replaceAll('\\', '/'));
    if (!fs.statSync(scriptPath).isFile()) return null;
    if (platform === 'win32' && !shimUsesCurrentNode(dir, env, cwd ?? process.cwd())) return null;
    return scriptPath;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function quoteCmdArg(value) {
  const str = String(value);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>()^%!;,=]/.test(str)) return str;
  // 成对的双引号让 cmd 保持引用状态，避免后面的 & 或 | 被当作命令分隔符。
  const escaped = str.replace(/(\\+)(?=["%]|$)/g, '$1$1').replaceAll('"', '""');
  return `"${escaped.replaceAll('%', '"^%"')}"`;
}

function hasEnvNodeShebang(binary) {
  if (!isExecutableFile(binary, { allowNodeScript: false })) return false;
  let fd;
  try {
    fd = fs.openSync(binary, 'r');
    const buf = Buffer.alloc(256);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytes < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
    const prefix = buf.subarray(0, bytes);
    if (bytes === buf.length && !prefix.includes(0x0a)) return false;
    const firstLine = prefix.toString('utf8').split(/\r?\n/, 1)[0];
    return /^#!\s*\/usr\/bin\/env(?:\s+-S)?\s+node\s*$/.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function buildSpawnCommand(
  binary,
  args,
  platform = process.platform,
  env = process.env,
  cwd
) {
  if (/\.(mjs|cjs|js)$/i.test(binary)) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  if (/\.(cmd|bat)$/i.test(binary)) {
    const unwrapped = unwrapNodeCmdShim(binary, platform, env, cwd);
    if (unwrapped) {
      return {
        cmd: process.execPath,
        args: [unwrapped, ...args],
        windowsVerbatimArguments: false,
      };
    }
    if (platform === 'win32') {
      const cmdLine = [binary, ...args].map(quoteCmdArg).join(' ');
      return {
        cmd: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${cmdLine}"`],
        windowsVerbatimArguments: true,
      };
    }
  }
  if (
    platform !== 'win32' &&
    binary &&
    path.isAbsolute(binary) &&
    !whichBinary('node', env, platform) &&
    hasEnvNodeShebang(binary)
  ) {
    return { cmd: process.execPath, args: [binary, ...args], windowsVerbatimArguments: false };
  }
  return { cmd: binary, args, windowsVerbatimArguments: false };
}

export function probeTargetVersion(binary) {
  if (!binary) return null;
  try {
    const spawnCmd = buildSpawnCommand(binary, ['--version']);
    const r = spawnSync(spawnCmd.cmd, spawnCmd.args, {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
    });
    if (r.error || r.status !== 0) return null;
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    return text.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

export function runSpawnCommandAsync(binary, args, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let child;
    try {
      const spawnCmd = buildSpawnCommand(binary, args);
      child = spawn(spawnCmd.cmd, spawnCmd.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
      });
    } catch (err) {
      resolve({ status: null, stdout: '', stderr: err?.message || '' });
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      finish({ status: null, stdout, stderr: stderr || 'probe timeout' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', (err) => finish({ status: null, stdout, stderr: err?.message || '' }));
    child.once('close', (code) => finish({ status: code, stdout, stderr }));
  });
}

export async function probeTargetVersionAsync(binary) {
  if (!binary) return null;
  const res = await runSpawnCommandAsync(binary, ['--version'], 3000);
  if (res.status !== 0) return null;
  const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return text.split('\n')[0]?.trim() || null;
}

export function discoverAllTargets() {
  const result = {};
  for (const [id, spec] of Object.entries(CANDIDATE_SPECS)) {
    const binary = resolveTargetBinary(id);
    const installed = !!binary && isExecutableFile(binary);
    result[id] = {
      id,
      phase: spec.phase,
      driverReady: spec.phase === 1,
      installed,
      binary: installed ? binary : null,
      version: installed ? probeTargetVersion(binary) : null,
    };
  }
  return result;
}

export async function discoverAllTargetsAsync() {
  const entries = await Promise.all(
    Object.entries(CANDIDATE_SPECS).map(async ([id, spec]) => {
      const binary = resolveTargetBinary(id);
      const installed = !!binary && isExecutableFile(binary);
      const version = installed ? await probeTargetVersionAsync(binary) : null;
      return [
        id,
        {
          id,
          phase: spec.phase,
          driverReady: spec.phase === 1,
          installed,
          binary: installed ? binary : null,
          version,
        },
      ];
    })
  );
  return Object.fromEntries(entries);
}
