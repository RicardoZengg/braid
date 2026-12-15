import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile } from './state-lock.mjs';
import { PACKAGE_VERSION } from './update-check.mjs';

function listFiles(root) {
  const files = [];
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const stat = fs.lstatSync(path.join(root, name));
    if (stat.isSymbolicLink()) throw new Error('Unexpected link in Codex bundle: ' + name);
    if (stat.isFile()) files.push(name);
  }
  return files.sort();
}

function publish(file, bytes) {
  const tmp = file + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx' });
    replaceFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// 只修复已安装、同版本且文件清单一致的本地插件。新装与跨版本升级交给 Codex。
export function recoverCodexCache(
  bundle,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
) {
  const cache = path.join(codexHome, 'plugins', 'cache', 'braid-local', 'braid', PACKAGE_VERSION);
  if (!fs.existsSync(cache) || fs.lstatSync(cache).isSymbolicLink()) return null;
  const files = listFiles(bundle);
  if (JSON.stringify(files) !== JSON.stringify(listFiles(cache))) return null;
  const manifest = path.join('.codex-plugin', 'plugin.json');
  for (const root of [bundle, cache]) {
    const plugin = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
    if (plugin.name !== 'braid' || plugin.version !== PACKAGE_VERSION) return null;
  }
  const previous = new Map();
  try {
    for (const name of files) {
      const dest = path.join(cache, name);
      const before = fs.readFileSync(dest);
      const after = fs.readFileSync(path.join(bundle, name));
      if (before.equals(after)) continue;
      publish(dest, after);
      previous.set(dest, before);
    }
    for (const name of files) {
      if (
        !fs.readFileSync(path.join(cache, name)).equals(fs.readFileSync(path.join(bundle, name)))
      ) {
        throw new Error('Codex cache verification failed: ' + name);
      }
    }
    return { verified: files.length, updated: previous.size };
  } catch (error) {
    for (const [file, bytes] of previous) publish(file, bytes);
    throw error;
  }
}
