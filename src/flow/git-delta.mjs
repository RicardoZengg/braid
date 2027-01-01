import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { repoRoot } from '../workspace-paths.mjs';
import { excerpt } from './state.mjs';

const DEFAULT_MAX_DIFF_BYTES = 24 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024;
const MAX_HASH_FILE_BYTES = 16 * 1024 * 1024;

function gitOutput(cwd, args) {
  const { status, stdout } = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  // Porcelain -z uses leading spaces and trailing NULs; only trim human-readable output.
  return status === 0 ? stdout : null;
}

export function gitHeadSha(cwd) {
  return gitOutput(repoRoot(cwd), ['rev-parse', '--verify', 'HEAD'])?.trim() || null;
}

function parsePorcelainZ(root, raw) {
  const map = new Map();
  if (!raw) return map;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    // In -z mode a rename/copy emits the destination first, then the unprefixed source.
    const from = /[RC]/u.test(status) ? tokens[++i] : null;
    if (file) map.set(file, { status, sig: dirtyFileSignature(root, file), ...(from && { from }) });
  }
  return map;
}

function dirtyFileSignature(root, relFile) {
  const absPath = path.join(root, relFile);
  try {
    const st = fs.lstatSync(absPath, { bigint: true });
    if (st.isSymbolicLink()) return `lnk:${fs.readlinkSync(absPath)}`;
    if (!st.isFile()) return `dir:${st.mode}:${st.mtimeNs}`;
    if (st.size <= BigInt(MAX_HASH_FILE_BYTES)) {
      const digest = createHash('sha1').update(fs.readFileSync(absPath)).digest('hex');
      return `sha1:${st.mode}:${digest}`;
    }
    return `stat:${st.mode}:${st.size}:${st.mtimeNs}`;
  } catch {
    return 'missing';
  }
}

function gitStatusMap(root) {
  const raw = gitOutput(root, ['status', '--porcelain=v1', '-z', '-uall']);
  return raw === null ? null : parsePorcelainZ(root, raw);
}

// Fingerprints only paths already dirty in `git status --porcelain` (0 reads in clean repos).
export function captureGitBaseline(cwd) {
  const root = repoRoot(cwd);
  return {
    root,
    head: gitHeadSha(root),
    statusMap: gitStatusMap(root),
  };
}

function boundBlock(text, maxBytes, suffix) {
  if (!text) return '';
  const res = excerpt(text, maxBytes);
  return res.truncated ? `${res.text}\n${suffix}` : res.text;
}

function collectCommittedNameStatus(root, baseHead, currentHead, statusByFile) {
  if (!baseHead || !currentHead || currentHead === baseHead) return;
  const raw = gitOutput(root, ['diff', '--name-status', '-z', baseHead, currentHead]);
  if (!raw) return;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length - 1;) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) i += 1;
    const file = tokens[i++];
    if (file) statusByFile.set(file, `${status} ${file}`);
  }
}

function collectChangedStatusMap(cwd, baseline, current) {
  const root = baseline.root || repoRoot(cwd);
  const baseHead = baseline.head || null;
  const currentHead = current ? current.head : gitHeadSha(root);
  const statusByFile = new Map();

  collectCommittedNameStatus(root, baseHead, currentHead, statusByFile);
  const beforeMap = baseline.statusMap instanceof Map ? baseline.statusMap : null;
  const afterMap = current ? current.statusMap : gitStatusMap(root);
  if (beforeMap && afterMap) {
    for (const [file, after] of afterMap) {
      const before = beforeMap.get(file);
      const afterStatus = typeof after === 'string' ? after : after.status;
      const beforeStatus = typeof before === 'string' ? before : before?.status;
      const changed =
        !before ||
        beforeStatus !== afterStatus ||
        (typeof after === 'object' && typeof before === 'object' && before.sig !== after.sig);
      if (changed) {
        statusByFile.set(file, `${afterStatus.trim() || 'M'} ${file}`);
      }
    }
    for (const [file] of beforeMap) {
      if (!afterMap.has(file)) statusByFile.set(file, `reverted/cleaned ${file}`);
    }
  }
  return { root, baseHead, statusByFile };
}

export function collectGitManifest(cwd, baseline) {
  if (!baseline) return { baseHead: null, files: [], statusShort: '', diffStat: '' };
  const { root, baseHead, statusByFile } = collectChangedStatusMap(cwd, baseline);
  const files = [...statusByFile.keys()];
  const statusShort = boundBlock(
    [...statusByFile.values()].join('\n'),
    MAX_MANIFEST_BYTES,
    '... [status list truncated]'
  );
  let diffStat = '';
  if (baseHead && files.length > 0) {
    const stat = gitOutput(root, ['diff', '--stat', baseHead, '--', ...files]);
    diffStat = boundBlock(stat?.trim(), MAX_MANIFEST_BYTES, '... [diff --stat truncated]');
  }
  return { baseHead, files, statusShort, diffStat };
}

export function readGitDiff(cwd, baseHead, files, maxDiffBytes = DEFAULT_MAX_DIFF_BYTES) {
  if (!baseHead || !Array.isArray(files) || files.length === 0) return '';
  const root = repoRoot(cwd);
  const diff = gitOutput(root, [
    '-c',
    'core.quotepath=false',
    'diff',
    '--no-ext-diff',
    baseHead,
    '--',
    ...files,
  ]);
  return boundBlock(diff?.trim(), maxDiffBytes, '... [diff truncated]');
}

export function collectGitFiles(cwd, baseline, current) {
  if (!baseline) return [];
  return [...collectChangedStatusMap(cwd, baseline, current).statusByFile.keys()];
}

export function collectGitDelta(cwd, baseline, maxDiffBytes = DEFAULT_MAX_DIFF_BYTES) {
  if (!baseline) return { files: [], diff: '' };
  const { root, baseHead, statusByFile } = collectChangedStatusMap(cwd, baseline);
  const files = [...statusByFile.keys()];
  return { files, diff: readGitDiff(root, baseHead, files, maxDiffBytes) };
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '')
    .trim()
    .replaceAll('\\', '/');
  let regexStr = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 2;
      } else {
        regexStr += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      regexStr += '[^/]*';
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  return new RegExp(`${regexStr}$`, 'u');
}

export function matchesAnyGlob(files, patterns) {
  if (!Array.isArray(files) || !files.length) return false;
  const list = Array.isArray(patterns) ? patterns : [patterns];
  const regexes = list.filter(Boolean).map(globToRegExp);
  if (!regexes.length) return false;
  return files.some((f) => {
    const norm = String(f).replaceAll('\\', '/');
    return regexes.some((rx) => rx.test(norm));
  });
}
