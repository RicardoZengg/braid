import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeBraidBin } from './paths.mjs';

export async function startSidecarServer({
  port = 0,
  token,
  workspaceFallback,
  strictReadAuth = false,
  allowedHosts,
  host,
  env = {},
  cwd = process.cwd(),
} = {}) {
  const args = ['sidecar', '--port', String(port)];
  if (host) args.push('--host', host);
  if (workspaceFallback) args.push('--workspace', workspaceFallback);
  const childEnv = { ...process.env, BRAID_NO_UPDATE_CHECK: '1', ...env };
  if (token !== undefined) childEnv.ANTIGRAVITY_SIDECAR_UI_TOKEN = String(token || '');
  if (strictReadAuth) childEnv.BRAID_UI_STRICT_READ_AUTH = '1';
  if (allowedHosts !== undefined) {
    childEnv.BRAID_UI_ALLOWED_HOSTS = Array.isArray(allowedHosts)
      ? allowedHosts.join(',')
      : String(allowedHosts || '');
  }
  const child = spawn(nativeBraidBin(), args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let stdout = '';
  let stderr = '';
  const actualPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Sidecar did not start: ${stderr || stdout}`));
    }, 15_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
    };
    const onStdout = (chunk) => {
      stdout += chunk.toString('utf8');
      const match = /\[sidecar\] listening on 127\.0\.0\.1:(\d+)/u.exec(stdout);
      if (!match) return;
      cleanup();
      resolve(Number(match[1]));
    };
    const onStderr = (chunk) => {
      stderr += chunk.toString('utf8');
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Sidecar exited with ${code}: ${stderr}`));
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('exit', onExit);
  });
  return {
    host: '127.0.0.1',
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    child,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([closed, delay(3000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
}
