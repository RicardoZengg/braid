import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(SELF_DIR, '..');

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function nativeBinaryFileName(platform = process.platform) {
  return platform === 'win32' ? 'braid.exe' : 'braid';
}

export function resolveNativeBraidBin({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  packageRoot = PACKAGE_ROOT,
} = {}) {
  const explicit = typeof env.BRAID_BIN_NATIVE === 'string' ? env.BRAID_BIN_NATIVE.trim() : '';
  if (explicit) {
    const resolved = path.resolve(explicit);
    return isRegularFile(resolved) ? resolved : null;
  }
  const binName = nativeBinaryFileName(platform);
  const candidates = [
    path.join(packageRoot, 'native', `${platform}-${arch}`, binName),
    path.join(packageRoot, 'rust', 'target', 'release', binName),
    path.join(packageRoot, 'rust', 'target', 'debug', binName),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}

export function isNativeWorkerEnabled(env = process.env) {
  const raw = String(env.BRAID_NATIVE_WORKER ?? '')
    .trim()
    .toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return false;
}
