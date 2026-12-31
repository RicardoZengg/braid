import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const runtimeFile = fileURLToPath(new URL('./braid-runtime.json', import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const copied = fs.existsSync(runtimeFile);
const pinned = new Map();

function runtimeError(reason) {
  return {
    error: {
      exitCode: 1,
      stdout: '',
      stderr: `braid error: ${reason}; reinstall the Braid plugin and restart the host.`,
    },
  };
}

// Recheck both files before each request: a desktop host can outlive an in-place upgrade.
export function resolveMcpRuntime(braidBin) {
  try {
    const runtime = copied ? readJson(runtimeFile) : null;
    const bin = runtime?.braidBin ?? braidBin;
    if (
      !bin ||
      !path.isAbsolute(bin) ||
      !fs.statSync(bin, { throwIfNoEntry: false })?.isFile() ||
      (copied && (!runtime?.braidBin || (braidBin && path.resolve(braidBin) !== path.resolve(bin))))
    ) {
      return runtimeError('missing or changed braidBin in braid-runtime.json');
    }
    const root = path.resolve(path.dirname(fs.realpathSync(bin)), '..');
    const manifest = path.join(root, 'package.json');
    const adapter = path.join(root, 'src', 'mcp-adapter.mjs');
    // Standalone CLI overrides without a Braid package are CLI-only, not installed plugins.
    if (!copied && !pinned.has(root) && !fs.existsSync(adapter)) return { bin };
    const { name, version } = readJson(manifest);
    if (
      name !== '@ricardozengg/braid' ||
      !version ||
      (copied && runtime.version !== version) ||
      (pinned.has(root) && pinned.get(root) !== version)
    )
      return runtimeError('Braid package version mismatch');
    if (!fs.statSync(adapter, { throwIfNoEntry: false })?.isFile())
      return runtimeError('missing Braid package adapter');
    pinned.set(root, version);
    return { bin, adapter };
  } catch {
    return runtimeError('invalid braid-runtime.json or braidBin package');
  }
}

export function validateToolCwd(rawCwd) {
  if (rawCwd === undefined || rawCwd === null || String(rawCwd).trim() === '') {
    return {
      ok: false,
      error: 'Missing required `cwd`: pass an existing workspace/repository directory.',
    };
  }
  const resolved = path.resolve(String(rawCwd).trim());
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { ok: false, error: `Invalid \`cwd\`: directory does not exist (${resolved}).` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: `Invalid \`cwd\`: path is not a directory (${resolved}).` };
  }
  return { ok: true, cwd: resolved };
}

export function runCliAsync(braidBin, cliArgs, { cwd, stdinText = null, env = null }) {
  const runtime = resolveMcpRuntime(braidBin);
  if (runtime.error) return Promise.resolve(runtime.error);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runtime.bin, ...cliArgs], {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }
    child.stdout.on('data', (chunk) => {
      stdout += outDec.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += errDec.write(chunk);
    });
    child.once('error', (err) => {
      stdout += outDec.end();
      stderr += errDec.end();
      resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.once('close', (code) => {
      stdout += outDec.end();
      stderr += errDec.end();
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function formatTextOutcome(res, isError) {
  const content = [{ type: 'text', text: (res.stdout || res.stderr).trim() }];
  if (res.stdout && res.stderr) {
    const notice = res.stderr
      .split('\n')
      .find((line) => line.startsWith('[braid] update available:'));
    if (notice) content.push({ type: 'text', text: notice.trim() });
  }
  return { isError, content };
}
