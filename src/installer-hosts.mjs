import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOST_IDS, HOST_SPECS } from './host-registry.mjs';
import { buildSpawnCommand, braidHomeDir } from './targets.mjs';
import { PACKAGE_ROOT } from './installer-templates.mjs';
import { syncDshClient } from './ui/sync-dsh-client.mjs';
import { PACKAGE_VERSION } from './update-check.mjs';
import { invokeNativeCoreAction } from './native-core.mjs';

export const INSTALLABLE_HOSTS = Object.freeze(HOST_IDS.filter((id) => HOST_SPECS[id].installable));
const REPO_URL = 'https://github.com/RicardoZengg/braid';
const AUTHOR_URL = 'https://github.com/RicardoZengg';
const KEYWORDS = (
  'braid orchestration multi-agent coding-agent subagents code-review ' +
  'mcp mcp-server agent-skills antigravity codex claude-code deepseek-harness grok ' +
  'grok-build delegation'
).split(' ');

const DSH_PACKAGE_NAME = '@ricardozengg/braid';
const LEGACY_DSH_PACKAGE_NAME = 'braid';

export function installPlan(
  host,
  discovered = {},
  { ids = Object.keys(discovered), config, force = false } = {}
) {
  const targets = ids.map((id) => ({
    id,
    installed: Boolean(discovered[id]?.installed),
    binary: Boolean(discovered[id]?.binary),
    enabled: config?.agents?.[id]?.enabled !== false,
  }));
  const decision = invokeNativeCoreAction('install_plan', {
    host,
    hosts: INSTALLABLE_HOSTS,
    targets,
    force,
  });
  if (decision) return decision;
  if (host !== 'all' && !INSTALLABLE_HOSTS.includes(host))
    throw new Error('Invalid installation host');
  return {
    hosts: host === 'all' ? INSTALLABLE_HOSTS : [host],
    mount: targets.filter((t) => force || (t.installed && t.enabled)).map((t) => t.id),
    pin: targets.filter((t) => t.installed && t.binary).map((t) => t.id),
    registerDsh: host === 'dsh',
  };
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

const READONLY_FS_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Regenerating the in-package bundle is best-effort: a global install can live in a read-only
 * prefix (npm -g, pnpm store, nix), and skipping it must not abort the user-home bundle install.
 */
export function guardPackageRootWrite(write, label) {
  try {
    return write();
  } catch (err) {
    if (!READONLY_FS_CODES.has(err?.code)) throw err;
    process.stderr.write(
      `braid: skipped in-package ${label} (read-only install: ${err.code}); ` +
        'user-home bundles were still installed.\n'
    );
    return null;
  }
}

function runHostCli(binary, args, timeout = 20000) {
  const spawnCmd = buildSpawnCommand(binary, args);
  return spawnSync(spawnCmd.cmd, spawnCmd.args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
  });
}

function dshDesktopDependencies() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const pkgPath = path.join(dshHome, 'profiles', 'desktop', 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (
      parsed?.dependencies &&
      typeof parsed.dependencies === 'object' &&
      !Array.isArray(parsed.dependencies)
    ) {
      return parsed.dependencies;
    }
  } catch {}
  return {};
}

function readRootPackageName(packageRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    if (typeof parsed?.name === 'string' && parsed.name.trim()) return parsed.name.trim();
  } catch {}
  return DSH_PACKAGE_NAME;
}

function formatCliStep(step, res) {
  return {
    step,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

export function installManifestPath() {
  return path.join(braidHomeDir(), 'install-manifest.json');
}

export function readInstallManifest(manifestPath = installManifestPath()) {
  try {
    if (!fs.existsSync(manifestPath)) return { version: PACKAGE_VERSION, hosts: {} };
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.hosts) return parsed;
  } catch {}
  return { version: PACKAGE_VERSION, hosts: {} };
}

export function writeInstallManifest(manifest, manifestPath = installManifestPath()) {
  const payload = {
    version: PACKAGE_VERSION,
    updatedAt: new Date().toISOString(),
    hosts: manifest.hosts || {},
  };
  writeJsonFile(manifestPath, payload);
  return manifestPath;
}

// v1.4 B2: one receipt per host, so `install --host all` can never read as "all registered".
// registered = the host CLI ran and succeeded; prepared = only files were written (dry-run);
// manual_step_required = nothing was attempted, the user must run next_command;
// failed = the CLI ran and errored, with the reason kept for the human output.
export function registrationReceipt({
  dryRun = false,
  attempted = false,
  ok = false,
  error = '',
  nextCommand = '',
} = {}) {
  const decision = invokeNativeCoreAction('registration_receipt', {
    dryRun,
    attempted,
    ok,
    error,
    nextCommand,
  });
  if (decision) return decision;
  if (dryRun) return { registration_status: 'prepared' };
  if (attempted && ok) return { registration_status: 'registered' };
  const receipt = attempted
    ? { registration_status: 'failed', error: error || 'registration command failed' }
    : { registration_status: 'manual_step_required' };
  if (nextCommand) receipt.next_command = nextCommand;
  return receipt;
}

export function registrationFailureReason(registration, fallback = 'registration command failed') {
  const step = (registration?.details || []).find((d) => d && d.status !== 0);
  if (!step) return fallback;
  const message = String(step.stderr || step.stdout || `exit ${step.status}`)
    .split('\n')[0]
    .trim();
  return `${step.step}: ${message}`.slice(0, 200);
}

export function installForDshHost({
  discovered = {},
  dryRun = false,
  registerWithDshCli = false,
  packageRoot = PACKAGE_ROOT,
} = {}) {
  const dshDir = path.join(packageRoot, 'dsh');
  const patchPath = path.join(dshDir, 'cordis.patch.yml');
  const pkgPath = path.join(dshDir, 'package.json');
  const clientPath = path.join(dshDir, 'client.js');
  let synced = false;
  if (!dryRun && path.resolve(packageRoot) === path.resolve(PACKAGE_ROOT)) {
    try {
      synced = Boolean(syncDshClient().changed);
    } catch {}
  }

  const dshBin = discovered.dsh?.binary;
  const registration = { attempted: false, ok: false, details: [] };
  if (registerWithDshCli && dshBin && !dryRun) {
    registration.attempted = true;
    if (
      readRootPackageName(packageRoot) === DSH_PACKAGE_NAME &&
      Object.hasOwn(dshDesktopDependencies(), LEGACY_DSH_PACKAGE_NAME)
    ) {
      const rmLegacy = runHostCli(
        dshBin,
        ['plugin', '--profile', 'desktop', 'remove', LEGACY_DSH_PACKAGE_NAME],
        45000
      );
      registration.details.push(formatCliStep('dsh_plugin_migrate_remove_legacy', rmLegacy));
    }
    const res = runHostCli(dshBin, ['plugin', '--profile', 'desktop', 'add', packageRoot], 60000);
    registration.ok = res.status === 0;
    registration.details.push(formatCliStep('dsh_plugin_add', res));
  }

  const nextCommand = `dsh plugin --profile desktop add "${packageRoot}"`;
  return {
    host: 'dsh',
    dryRun,
    packageRoot,
    files: [patchPath, pkgPath, clientPath],
    synced,
    registration,
    installCommands: [nextCommand, 'dsh plugin --profile desktop add github:RicardoZengg/braid'],
    ...registrationReceipt({
      dryRun,
      attempted: registration.attempted,
      ok: registration.ok,
      error: registrationFailureReason(registration, 'dsh plugin registration failed'),
      nextCommand,
    }),
  };
}

export function installForClaudeHost({ dryRun = false, packageRoot = PACKAGE_ROOT } = {}) {
  const dir = path.join(packageRoot, '.claude-plugin');
  const pluginPath = path.join(dir, 'plugin.json');
  const marketPath = path.join(dir, 'marketplace.json');
  const desc =
    'Unified orchestration across coding agents — connect Antigravity, OpenAI Codex, ' +
    'Claude Code, DeepSeek Harness, and Grok Build via async delegation.';
  const plugin = {
    name: 'braid',
    version: PACKAGE_VERSION,
    description: desc,
    icon: 'assets/icon-512.png',
    author: { name: 'RicardoZeng', url: AUTHOR_URL },
    repository: REPO_URL,
    license: 'MIT',
    keywords: KEYWORDS,
    mcpServers: {
      braid: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/src/mcp/braid-mcp.mjs'] },
    },
  };
  const market = {
    name: 'braid',
    owner: { name: 'RicardoZeng', url: AUTHOR_URL },
    description: desc,
    plugins: [
      {
        name: 'braid',
        source: './',
        description:
          'Cross-harness async delegation connecting Antigravity (agy), OpenAI Codex (codex), ' +
          'Claude Code (claude), DeepSeek Harness (dsh), and Grok Build (grok).',
        tags: KEYWORDS,
      },
    ],
  };
  if (!dryRun) {
    guardPackageRootWrite(() => {
      writeJsonFile(pluginPath, plugin);
      writeJsonFile(marketPath, market);
    }, 'claude plugin manifests');
  }
  return {
    host: 'claude',
    dryRun,
    pluginRoot: dir,
    files: [pluginPath, marketPath],
    installCommands: [
      'claude plugin marketplace add RicardoZengg/braid',
      'claude plugin install braid@braid',
    ],
    ...registrationReceipt({
      dryRun,
      nextCommand:
        'claude plugin marketplace add RicardoZengg/braid && claude plugin install braid@braid',
    }),
  };
}

export function installForGrokHost({ dryRun = false, packageRoot = PACKAGE_ROOT } = {}) {
  const dir = path.join(packageRoot, '.grok-plugin');
  const pluginPath = path.join(dir, 'plugin.json');
  const marketPath = path.join(dir, 'marketplace.json');
  const desc =
    'Unified orchestration across coding agents — connect Antigravity, OpenAI Codex, ' +
    'Claude Code, DeepSeek Harness, and Grok Build via async delegation.';
  const plugin = {
    name: 'braid',
    version: PACKAGE_VERSION,
    description: desc,
    author: { name: 'RicardoZeng', url: AUTHOR_URL },
    homepage: REPO_URL,
    repository: REPO_URL,
    license: 'MIT',
    keywords: KEYWORDS,
    mcpServers: {
      braid: { command: 'node', args: ['${GROK_PLUGIN_ROOT}/src/mcp/braid-mcp.mjs'] },
    },
  };
  const market = {
    name: 'braid',
    description: desc,
    owner: { name: 'RicardoZeng', url: AUTHOR_URL },
    plugins: [
      {
        name: 'braid',
        source: { source: 'url', url: `${REPO_URL}.git` },
        category: 'development',
        description:
          'Cross-harness async delegation connecting Antigravity (agy), OpenAI Codex (codex), ' +
          'Claude Code (claude), DeepSeek Harness (dsh), and Grok Build (grok).',
        homepage: REPO_URL,
        keywords: KEYWORDS,
      },
    ],
  };
  if (!dryRun) {
    guardPackageRootWrite(() => {
      writeJsonFile(pluginPath, plugin);
      writeJsonFile(marketPath, market);
    }, 'grok plugin manifests');
  }
  return {
    host: 'grok',
    dryRun,
    pluginRoot: dir,
    files: [pluginPath, marketPath],
    installCommands: [
      'grok plugin marketplace add RicardoZengg/braid',
      'grok plugin install braid@braid --trust',
    ],
    ...registrationReceipt({
      dryRun,
      nextCommand:
        'grok plugin marketplace add RicardoZengg/braid && grok plugin install braid@braid --trust',
    }),
  };
}

// Neither a path in the installation ledger nor a directory name proves ownership.
function bundleManifest(root, ...parts) {
  try {
    let dir = root;
    for (const part of ['', ...parts]) {
      dir = path.join(dir, part);
      if (fs.lstatSync(dir).isSymbolicLink()) return null;
    }
    return JSON.parse(fs.readFileSync(dir, 'utf8'));
  } catch {
    return null;
  }
}

function ownedBundle(host, plugin, market = null) {
  const decision = invokeNativeCoreAction('uninstall_scope', { host, plugin, market });
  if (decision) return decision.owned === true;
  return (
    plugin?.name === 'braid' &&
    (host === 'agy'
      ? plugin.repository === REPO_URL
      : market?.name === 'braid-local' &&
        Array.isArray(market.plugins) &&
        market.plugins.some(
          (item) => item?.name === 'braid' && item.source?.path === './plugins/braid'
        ))
  );
}

function removeEmpty(dir) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function uninstallAgy({ manifest, dryRun, agyPluginsRoot }) {
  const defaultRoot =
    agyPluginsRoot ||
    process.env.BRAID_AGY_PLUGINS_DIR ||
    path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const pluginDir = path.join(defaultRoot, 'braid');
  const recorded = manifest.hosts?.agy?.pluginDir;
  const existed =
    (!recorded || path.resolve(recorded) === path.resolve(pluginDir)) &&
    ownedBundle('agy', bundleManifest(pluginDir, 'plugin.json'));
  if (existed && !dryRun) {
    for (const part of ['plugin.json', 'README.md', 'skills', 'sidecars', 'assets']) {
      fs.rmSync(path.join(pluginDir, part), { recursive: true, force: true });
    }
    removeEmpty(pluginDir);
  }
  return { host: 'agy', dryRun, path: pluginDir, removed: existed };
}

function uninstallCodex({ manifest, dryRun, codexMarketplaceRoot, discovered, registerWithCli }) {
  const defaultRoot =
    codexMarketplaceRoot ||
    process.env.BRAID_CODEX_MARKETPLACE_DIR ||
    path.join(braidHomeDir(), 'codex-marketplace');
  const marketRoot = defaultRoot;
  const recorded = manifest.hosts?.codex?.marketplaceRoot;
  const market = bundleManifest(marketRoot, '.agents', 'plugins', 'marketplace.json');
  const plugin = bundleManifest(marketRoot, 'plugins', 'braid', '.codex-plugin', 'plugin.json');
  const existed =
    (!recorded || path.resolve(recorded) === path.resolve(marketRoot)) &&
    ownedBundle('codex', plugin, market);
  const cli = { attempted: false, ok: false };
  const codexBin = discovered?.codex?.binary;
  if (existed && registerWithCli && codexBin && !dryRun) {
    cli.attempted = true;
    const pRm = runHostCli(codexBin, [
      '--enable',
      'plugins',
      'plugin',
      'remove',
      'braid@braid-local',
    ]);
    const mRm = runHostCli(codexBin, [
      '--enable',
      'plugins',
      'plugin',
      'marketplace',
      'remove',
      'braid-local',
    ]);
    cli.ok = pRm.status === 0 || mRm.status === 0;
  }
  if (existed && !dryRun) {
    fs.rmSync(path.join(marketRoot, 'plugins', 'braid'), { recursive: true, force: true });
    const file = path.join(marketRoot, '.agents', 'plugins', 'marketplace.json');
    market.plugins = market.plugins.filter(
      (item) => item?.name !== 'braid' || item.source?.path !== './plugins/braid'
    );
    if (market.plugins.length || Object.keys(market).length > 2) writeJsonFile(file, market);
    else fs.rmSync(file);
    for (const part of ['plugins', '.agents/plugins', '.agents', ''])
      removeEmpty(path.join(marketRoot, part));
  }
  return { host: 'codex', dryRun, path: marketRoot, removed: existed, cli };
}

function uninstallDsh({ dryRun, discovered, registerWithCli }) {
  const dshBin = discovered?.dsh?.binary;
  const cli = { attempted: false, ok: false };
  if (registerWithCli && dshBin && !dryRun) {
    cli.attempted = true;
    const deps = dshDesktopDependencies();
    const matched = [DSH_PACKAGE_NAME, LEGACY_DSH_PACKAGE_NAME].filter((name) =>
      Object.hasOwn(deps, name)
    );
    const removeNames = matched.length > 0 ? matched : [DSH_PACKAGE_NAME];
    for (const name of removeNames) {
      const res = runHostCli(dshBin, ['plugin', '--profile', 'desktop', 'remove', name], 45000);
      if (res.status === 0) cli.ok = true;
    }
  }
  return {
    host: 'dsh',
    dryRun,
    removed: cli.ok,
    cli,
    manualCommand: `dsh plugin --profile desktop remove ${DSH_PACKAGE_NAME}`,
  };
}

function uninstallManualHost(host, manualCommand) {
  return ({ dryRun }) => ({
    host,
    dryRun,
    removed: false,
    manualCommand,
  });
}

export const HOST_UNINSTALLERS = Object.freeze({
  agy: uninstallAgy,
  codex: uninstallCodex,
  dsh: uninstallDsh,
  claude: uninstallManualHost('claude', 'claude plugin uninstall braid@braid'),
  grok: uninstallManualHost('grok', 'grok plugin remove braid'),
});

export function runUninstall({
  host = 'all',
  dryRun = false,
  registerWithCli = true,
  discovered = {},
  agyPluginsRoot,
  codexMarketplaceRoot,
} = {}) {
  const { hosts: targetHosts } = installPlan(host);
  const manifestPath = installManifestPath();
  const manifest = readInstallManifest(manifestPath);
  const ctx = {
    manifest,
    dryRun,
    registerWithCli,
    discovered,
    agyPluginsRoot,
    codexMarketplaceRoot,
  };
  const results = [];

  for (const h of targetHosts) {
    const uninstaller = Object.hasOwn(HOST_UNINSTALLERS, h) ? HOST_UNINSTALLERS[h] : null;
    if (!uninstaller) continue;
    const result = uninstaller(ctx);
    results.push(result);
    if (!dryRun && result.removed && manifest.hosts?.[h]) delete manifest.hosts[h];
  }

  if (!dryRun && fs.existsSync(manifestPath)) {
    writeInstallManifest(manifest, manifestPath);
  }
  return { ok: true, host, dryRun, manifestPath, results };
}
