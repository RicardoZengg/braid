import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { braidHomeDir } from '../config.mjs';
import { PACKAGE_ROOT } from '../installer-templates.mjs';
import { nativeFlow } from './native.mjs';

let importHookRegistered = false;

function packageModuleUrls() {
  return {
    flowUrl: pathToFileURL(path.join(PACKAGE_ROOT, 'src', 'flow', 'index.mjs')).href,
    cliUrl: pathToFileURL(path.join(PACKAGE_ROOT, 'src', 'cli.mjs')).href,
  };
}

function makeImportHooks(flowUrl, cliUrl) {
  const textImportRe = /\.(?:md|txt)$/iu;
  const flowSpecifiers = new Set(['braid/flow', '@ricardozengg/braid/flow']);
  const cliSpecifiers = new Set(['braid', '@ricardozengg/braid']);
  return {
    resolve(specifier, context, nextResolve) {
      if (flowSpecifiers.has(specifier)) return { shortCircuit: true, url: flowUrl };
      if (cliSpecifiers.has(specifier)) return { shortCircuit: true, url: cliUrl };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('file:')) return nextLoad(url, context);
      const parsed = new URL(url);
      if (!textImportRe.test(parsed.pathname)) return nextLoad(url, context);
      parsed.search = '';
      parsed.hash = '';
      const text = fs.readFileSync(fileURLToPath(parsed), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(text)};\n`,
      };
    },
  };
}

// Legacy register() path: the same hooks, shipped as a data: module.
function buildHookSource(flowUrl, cliUrl) {
  const factory = `${makeImportHooks.toString()}`;
  const args = `${JSON.stringify(flowUrl)}, ${JSON.stringify(cliUrl)}`;
  return [
    "import fs from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    `const hooks = (${factory})(${args});`,
    'export const resolve = hooks.resolve;',
    'export const load = hooks.load;',
  ].join('\n');
}

export async function ensureFlowImportHook({
  loadModule = () => import('node:module'),
  force = false,
} = {}) {
  if (importHookRegistered && !force) return true;
  const nodeModule = await loadModule();
  const { flowUrl, cliUrl } = packageModuleUrls();
  if (typeof nodeModule?.registerHooks === 'function') {
    const hooks = makeImportHooks(flowUrl, cliUrl);
    nodeModule.registerHooks({ resolve: hooks.resolve, load: hooks.load });
  } else if (typeof nodeModule?.register === 'function') {
    const hookCode = buildHookSource(flowUrl, cliUrl);
    nodeModule.register(`data:text/javascript;charset=utf-8,${encodeURIComponent(hookCode)}`);
  } else {
    throw new Error('braid/flow requires Node.js >= 20.6 (node:module register support).');
  }
  importHookRegistered = true;
  return true;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function looksLikeExplicitPath(specifier) {
  return (
    specifier.endsWith('.mjs') ||
    specifier.includes('/') ||
    specifier.includes('\\') ||
    specifier.startsWith('.')
  );
}

function resolveExplicitFlowPath(raw, workspaceRoot) {
  const resolved = path.resolve(workspaceRoot, raw);
  if (isRegularFile(resolved)) {
    const base = path.basename(resolved);
    const name =
      base === 'flow.mjs'
        ? path.basename(path.dirname(resolved)) || 'flow'
        : path.basename(resolved, '.mjs');
    return { name, filePath: resolved, scope: 'explicit' };
  }
  if (isDirectory(resolved)) {
    const entry = path.join(resolved, 'flow.mjs');
    if (isRegularFile(entry)) {
      return { name: path.basename(resolved), filePath: entry, scope: 'explicit' };
    }
    throw new Error(`Flow directory "${resolved}" is missing flow.mjs.`);
  }
  throw new Error(`Flow script not found: ${resolved}`);
}

function resolveNamedFlowInDir(flowsDir, cleanName) {
  const packagedPath = path.join(flowsDir, cleanName, 'flow.mjs');
  if (isRegularFile(packagedPath)) return packagedPath;
  const flatPath = path.join(flowsDir, `${cleanName}.mjs`);
  if (isRegularFile(flatPath)) return flatPath;
  return null;
}

export function resolveFlowFile(specifier, workspaceRoot = process.cwd()) {
  const raw = String(specifier || '').trim();
  if (!raw) throw new Error('Flow name or `.mjs` file/directory path is required.');

  const explicit = looksLikeExplicitPath(raw);
  const cleanName = raw.replace(/\.mjs$/iu, '');
  const hit = nativeFlow('discover', () => ({
    root: workspaceRoot,
    home: braidHomeDir(),
    name: explicit ? path.resolve(workspaceRoot, raw) : cleanName,
  }));
  if (hit) {
    const filePath = path.normalize(hit.filePath);
    // Explicit files need not be .mjs; only that suffix is stripped by the CLI.
    const name =
      explicit && path.basename(filePath) !== 'flow.mjs'
        ? path.basename(filePath, '.mjs')
        : hit.name;
    return { name, filePath, scope: hit.scope };
  }
  if (explicit) return resolveExplicitFlowPath(raw, workspaceRoot);

  const wsDir = path.join(workspaceRoot, '.braid', 'flows');
  const wsHit = resolveNamedFlowInDir(wsDir, cleanName);
  if (wsHit) return { name: cleanName, filePath: wsHit, scope: 'workspace' };

  const globalDir = path.join(braidHomeDir(), 'flows');
  const globalHit = resolveNamedFlowInDir(globalDir, cleanName);
  if (globalHit) return { name: cleanName, filePath: globalHit, scope: 'global' };

  throw new Error(
    `Flow "${cleanName}" not found. Checked:\n` +
      `  - ${path.join(wsDir, cleanName, 'flow.mjs')}\n` +
      `  - ${path.join(wsDir, `${cleanName}.mjs`)}\n` +
      `  - ${path.join(globalDir, cleanName, 'flow.mjs')}\n` +
      `  - ${path.join(globalDir, `${cleanName}.mjs`)}`
  );
}

function safeReadDirEntries(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function collectScopedFlows(dirPath) {
  const byName = new Map();
  if (!isDirectory(dirPath)) return byName;
  const entries = safeReadDirEntries(dirPath);

  for (const entry of entries) {
    const packaged = path.join(dirPath, entry.name, 'flow.mjs');
    if (isRegularFile(packaged)) byName.set(entry.name, packaged);
  }
  for (const entry of entries) {
    if (!entry.name.endsWith('.mjs')) continue;
    const flatPath = path.join(dirPath, entry.name);
    const name = entry.name.slice(0, -4);
    if (!byName.has(name) && isRegularFile(flatPath)) byName.set(name, flatPath);
  }
  return byName;
}

function scanFlowDir(dirPath, scope, seenNames) {
  const byName = collectScopedFlows(dirPath);
  const sortedNames = [...byName.keys()].sort((a, b) => a.localeCompare(b));
  return sortedNames.map((name) => {
    const shadowed = seenNames.has(name);
    seenNames.add(name);
    return { name, scope, path: byName.get(name), shadowed };
  });
}

export function listFlows(workspaceRoot = process.cwd()) {
  const home = braidHomeDir();
  const listed = nativeFlow('list', { root: workspaceRoot, home });
  if (listed) {
    // Rust sorts by bytes; the CLI orders names by locale within each scope.
    return listed.flows.sort((a, b) =>
      a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'workspace' ? -1 : 1
    );
  }
  const seen = new Set();
  const wsFlows = scanFlowDir(path.join(workspaceRoot, '.braid', 'flows'), 'workspace', seen);
  const globalFlows = scanFlowDir(path.join(home, 'flows'), 'global', seen);
  return [...wsFlows, ...globalFlows];
}

export async function loadFlowModule(flowFile, opts = {}) {
  await ensureFlowImportHook(opts);
  const mod = await import(pathToFileURL(flowFile).href);
  if (mod?.workflow && typeof mod.workflow === 'object' && !Array.isArray(mod.workflow)) {
    return { kind: 'staged', workflow: mod.workflow };
  }
  const fn = mod?.default;
  if (typeof fn !== 'function') {
    throw new Error(
      `Flow module "${flowFile}" must export a default async function or \`export const workflow\`.`
    );
  }
  return { kind: 'functional', runner: fn };
}

export async function loadFlowRunner(flowFile, opts = {}) {
  const loaded = await loadFlowModule(flowFile, opts);
  if (loaded.kind !== 'functional') {
    throw new Error(`Flow module "${flowFile}" exports a staged workflow, not a default runner.`);
  }
  return loaded.runner;
}
