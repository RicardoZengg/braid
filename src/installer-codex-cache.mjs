import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile } from './state-lock.mjs';
import { PACKAGE_VERSION } from './update-check.mjs';
import { invokeNativeCoreAction } from './native-core.mjs';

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

const MANAGED_SUBDIRS = new Set(['.codex-plugin', 'assets', 'mcp', 'skills', 'ui']);

function isManagedRelPath(rel) {
  if (rel === '.mcp.json') return true;
  const parts = rel.split(/[/\\]/u);
  return parts.length >= 2 && MANAGED_SUBDIRS.has(parts[0]);
}

function pruneEmptyParents(dir, stopRoot) {
  const root = path.resolve(stopRoot);
  let cur = path.resolve(dir);
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      if (fs.readdirSync(cur).length > 0) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

function rollbackCacheChanges(cache, previous, removed, created) {
  for (const [file, bytes] of previous) publish(file, bytes);
  for (const [file, bytes] of removed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    publish(file, bytes);
  }
  for (const file of created) {
    fs.rmSync(file, { force: true });
    pruneEmptyParents(path.dirname(file), cache);
  }
}

function verifyCacheSynced(bundle, cache, files) {
  if (JSON.stringify(listFiles(cache)) !== JSON.stringify(files)) {
    throw new Error('Codex cache verification failed: file list mismatch');
  }
  for (const name of files) {
    if (!fs.readFileSync(path.join(cache, name)).equals(fs.readFileSync(path.join(bundle, name)))) {
      throw new Error('Codex cache verification failed: ' + name);
    }
  }
}

// 修复已安装、同版本的本地插件缓存；仅允许托管子目录内增删文件，存在未知文件或跨版本时交回 Codex。
export function recoverCodexCache(
  bundle,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
) {
  const cache = path.join(codexHome, 'plugins', 'cache', 'braid-local', 'braid', PACKAGE_VERSION);
  if (!fs.existsSync(cache) || fs.lstatSync(cache).isSymbolicLink()) return null;
  const files = listFiles(bundle);
  const cacheFiles = listFiles(cache);
  const bundleSet = new Set(files);
  const cacheSet = new Set(cacheFiles);
  const extraInCache = cacheFiles.filter((name) => !bundleSet.has(name));
  const extraInBundle = files.filter((name) => !cacheSet.has(name));
  const manifest = path.join('.codex-plugin', 'plugin.json');
  const plugins = [bundle, cache].map((root) =>
    JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'))
  );
  const changed = [...extraInCache, ...extraInBundle];
  const decision = invokeNativeCoreAction('codex_cache_policy', {
    version: PACKAGE_VERSION,
    bundle: plugins[0],
    cache: plugins[1],
    changed,
  });
  const allow = decision
    ? decision.allow === true
    : changed.every(isManagedRelPath) &&
      plugins.every((plugin) => plugin?.name === 'braid' && plugin.version === PACKAGE_VERSION);
  if (!allow) return null;
  const previous = new Map();
  const removed = new Map();
  const created = [];
  try {
    for (const name of files) {
      const dest = path.join(cache, name);
      const after = fs.readFileSync(path.join(bundle, name));
      if (!cacheSet.has(name)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        publish(dest, after);
        created.push(dest);
        continue;
      }
      const before = fs.readFileSync(dest);
      if (before.equals(after)) continue;
      publish(dest, after);
      previous.set(dest, before);
    }
    for (const name of extraInCache) {
      const dest = path.join(cache, name);
      const bytes = fs.readFileSync(dest);
      fs.rmSync(dest);
      removed.set(dest, bytes);
      pruneEmptyParents(path.dirname(dest), cache);
    }
    verifyCacheSynced(bundle, cache, files);
    const result = { verified: files.length, updated: previous.size + created.length };
    if (removed.size > 0) result.removed = removed.size;
    return result;
  } catch (error) {
    rollbackCacheChanges(cache, previous, removed, created);
    throw error;
  }
}
