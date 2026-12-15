import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withStateLock } from './state-lock.mjs';
import { recoverCodexCache } from './installer-codex-cache.mjs';
import {
  buildSpawnCommand,
  braidHomeDir,
  discoverAllTargets,
  ensureDefaultGlobalConfig,
  globalConfigFilePath,
  isAgentEnabled,
  loadEffectiveConfig,
  savePinnedTargets,
} from './targets.mjs';
import {
  guardPackageRootWrite,
  installForClaudeHost,
  installForDshHost,
  installForGrokHost,
  installManifestPath,
  readInstallManifest,
  registrationFailureReason,
  registrationReceipt,
  writeInstallManifest,
} from './installer-hosts.mjs';
import { renderCodexDrawReference } from './codex-draw-reference.mjs';
import { renderAgyFlowSkill, renderCodexFlowSkill } from './flow/skill-template.mjs';
import {
  BRAID_BIN_PATH,
  MOUNTABLE_TARGET_IDS,
  PACKAGE_ROOT,
  renderAgyHostJobsSkill,
  renderAgyHostTargetSkill,
  renderAgySidecarManifest,
  renderCodexHostJobsSkill,
  renderCodexHostTargetSkill,
  renderGrokSearchReference,
} from './installer-templates.mjs';
import { syncDshClient } from './ui/sync-dsh-client.mjs';
import { PACKAGE_VERSION } from './update-check.mjs';

export { BRAID_BIN_PATH, PACKAGE_ROOT } from './installer-templates.mjs';
export {
  INSTALLABLE_HOSTS,
  installForClaudeHost,
  installForDshHost,
  installForGrokHost,
  installManifestPath,
  readInstallManifest,
  runUninstall,
} from './installer-hosts.mjs';

function writeCleanDirFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function pruneStaleEntries(dirPath, keepNames) {
  if (!fs.existsSync(dirPath)) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (keepNames.has(entry)) continue;
    try {
      fs.rmSync(path.join(dirPath, entry), { recursive: true, force: true });
    } catch {}
  }
}

function writeTargetReferences(skillDir, targetId, hostMode, braidBin, platform) {
  const refsDir = path.join(skillDir, 'references');
  if (targetId === 'codex') {
    writeCleanDirFile(
      path.join(refsDir, 'draw.md'),
      renderCodexDrawReference({ hostMode, braidBin, platform })
    );
    pruneStaleEntries(refsDir, new Set(['draw.md']));
  } else if (targetId === 'grok') {
    writeCleanDirFile(path.join(refsDir, 'live-search.md'), renderGrokSearchReference());
    pruneStaleEntries(refsDir, new Set(['live-search.md']));
  } else {
    try {
      fs.rmSync(refsDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Install the Antigravity (`agy`) plugin bundle into `~/.gemini/config/plugins/braid/`.
 */
export function installForAgyHost({
  discovered,
  force = false,
  dryRun = false,
  config = null,
  braidBin = BRAID_BIN_PATH,
  platform = process.platform,
  pluginsRoot = process.env.BRAID_AGY_PLUGINS_DIR ||
    path.join(os.homedir(), '.gemini', 'config', 'plugins'),
}) {
  const effectiveConfig = config || loadEffectiveConfig().config;
  const pluginDir = path.join(pluginsRoot, 'braid');
  const skillsRoot = path.join(pluginDir, 'skills');
  const mountedTargets = MOUNTABLE_TARGET_IDS.filter(
    (id) => force || (discovered[id]?.installed && isAgentEnabled(effectiveConfig, id))
  );
  const flowMounted = force || isAgentEnabled(effectiveConfig, 'flow');
  const sidecarsRoot = path.join(pluginDir, 'sidecars');
  const sidecarPath = path.join(sidecarsRoot, 'braid_board', 'sidecar.json');
  const skills = [
    ...mountedTargets.map((t) => `braid-${t}`),
    ...(flowMounted ? ['braid-flow'] : []),
    'braid-jobs',
  ];
  if (dryRun) {
    return {
      host: 'agy',
      dryRun: true,
      pluginDir,
      sidecar: sidecarPath,
      skills,
      registration_status: 'prepared',
    };
  }

  fs.mkdirSync(skillsRoot, { recursive: true });
  pruneStaleEntries(skillsRoot, new Set(skills));
  for (const targetId of mountedTargets) {
    const skillDir = path.join(skillsRoot, `braid-${targetId}`);
    writeCleanDirFile(
      path.join(skillDir, 'SKILL.md'),
      renderAgyHostTargetSkill({ targetId, braidBin, platform })
    );
    writeTargetReferences(skillDir, targetId, 'agy', braidBin, platform);
  }
  if (flowMounted) {
    writeCleanDirFile(
      path.join(skillsRoot, 'braid-flow', 'SKILL.md'),
      renderAgyFlowSkill({ braidBin, platform })
    );
  }
  writeCleanDirFile(
    path.join(skillsRoot, 'braid-jobs', 'SKILL.md'),
    renderAgyHostJobsSkill({ braidBin, platform })
  );

  pruneStaleEntries(sidecarsRoot, new Set(['braid_board']));
  writeCleanDirFile(sidecarPath, JSON.stringify(renderAgySidecarManifest(), null, 2) + '\n');
  pruneStaleEntries(path.dirname(sidecarPath), new Set(['sidecar.json']));

  const srcIconSvg = path.join(PACKAGE_ROOT, 'assets', 'icon.svg');
  const hasIconSvg = fs.existsSync(srcIconSvg);
  if (hasIconSvg) {
    fs.mkdirSync(path.join(pluginDir, 'assets'), { recursive: true });
    fs.copyFileSync(srcIconSvg, path.join(pluginDir, 'assets', 'icon.svg'));
  }

  const manifest = {
    name: 'braid',
    displayName: 'Braid',
    version: PACKAGE_VERSION,
    description:
      'Unified orchestration across coding agents — connect Antigravity (agy), OpenAI Codex, ' +
      'Claude Code, DeepSeek Harness (dsh), and Grok Build (grok) via async delegation and ' +
      'programmable cross-harness workflows (braid-flow).',
    ...(hasIconSvg ? { logo: 'assets/icon.svg' } : {}),
    author: 'RicardoZeng',
    repository: 'https://github.com/RicardoZengg/braid',
    suggestedPrompts: [
      'Use braid-codex in --readonly mode to review our current git diff',
      'Use braid-agy with --model hydrogen --effort xhigh to review this design',
      'Use braid-flow to list or run saved cross-harness workflows in this workspace',
    ],
  };
  writeCleanDirFile(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeCleanDirFile(
    path.join(pluginDir, 'README.md'),
    `# Braid (Antigravity Host Bundle)\n\nGenerated by \`braid install\`. Provides:\n` +
      mountedTargets.map((t) => `- \`braid-${t}\`\n`).join('') +
      `- \`braid-flow\`\n- \`braid-jobs\` (internal)\n`
  );

  return {
    host: 'agy',
    pluginDir,
    sidecar: sidecarPath,
    skills: [
      ...mountedTargets.map((t) => `braid-${t}`),
      ...(flowMounted ? ['braid-flow'] : []),
      'braid-jobs',
    ],
    // agy registers by discovering the written plugin bundle; no host CLI step exists.
    registration_status: 'registered',
  };
}

function copyPluginAssets(destRoot) {
  const srcAssetsDir = path.join(PACKAGE_ROOT, 'assets');
  const destAssetsDir = path.join(destRoot, 'assets');
  const copied = { svg: false, png128: false };
  for (const [key, filename] of [
    ['svg', 'icon.svg'],
    ['png128', 'icon-128.png'],
  ]) {
    const src = path.resolve(srcAssetsDir, filename);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(destAssetsDir, { recursive: true });
    const dst = path.resolve(destAssetsDir, filename);
    if (src !== dst) fs.copyFileSync(src, dst);
    copied[key] = true;
  }
  return copied;
}

function writeCodexBundleAtRoot({
  bundleRoot,
  discovered,
  force,
  config = null,
  respectEnabled = true,
  braidBin,
  mcpCommand = 'node',
  mcpArgs = ['src/mcp/braid-mcp.mjs'],
}) {
  const effectiveConfig = config || loadEffectiveConfig().config;
  const skillsRoot = path.join(bundleRoot, 'skills');
  fs.rmSync(skillsRoot, { recursive: true, force: true });
  fs.mkdirSync(skillsRoot, { recursive: true });

  const mountedTargets = [];
  for (const targetId of MOUNTABLE_TARGET_IDS) {
    const enabled = !respectEnabled || isAgentEnabled(effectiveConfig, targetId);
    if (force || (discovered[targetId]?.installed && enabled)) {
      mountedTargets.push(targetId);
      const skillDir = path.join(skillsRoot, targetId);
      writeCleanDirFile(
        path.join(skillDir, 'SKILL.md'),
        renderCodexHostTargetSkill({ targetId, braidBin })
      );
      writeTargetReferences(skillDir, targetId, 'mcp', braidBin);
    }
  }
  const flowMounted = force || !respectEnabled || isAgentEnabled(effectiveConfig, 'flow');
  if (flowMounted) {
    writeCleanDirFile(
      path.join(skillsRoot, 'flow', 'SKILL.md'),
      renderCodexFlowSkill({ braidBin })
    );
  }
  writeCleanDirFile(path.join(skillsRoot, 'jobs', 'SKILL.md'), renderCodexHostJobsSkill());

  const assets = copyPluginAssets(bundleRoot);

  const codexManifest = {
    name: 'braid',
    version: PACKAGE_VERSION,
    description:
      'Persona-free cross-harness delegation & programmable workflows for Codex ' +
      '($braid:agy, $braid:codex, $braid:claude, $braid:dsh, $braid:grok, ' +
      '$braid:flow + braid MCP).',
    keywords: (
      'braid braid-flow workflows orchestration multi-agent coding-agent subagents code-review ' +
      'mcp agent-skills agy antigravity codex claude-code deepseek-harness dsh grok ' +
      'multi-harness delegation'
    ).split(' '),
    skills: './skills/',
    mcpServers: './.mcp.json',
    interface: {
      displayName: 'Braid',
      shortDescription:
        'Delegate tasks or run programmable cross-harness workflows across ' +
        'Antigravity, Codex, Claude Code, DeepSeek Harness, and Grok Build.',
      developerName: 'RicardoZeng',
      category: 'Developer Tools',
      capabilities: ['Skills', 'MCP'],
      ...(assets.svg ? { composerIcon: './assets/icon.svg' } : {}),
      ...(assets.png128 ? { logo: './assets/icon-128.png' } : {}),
      defaultPrompt: [
        'Use $braid:agy in readonly mode to analyze this module',
        'Use $braid:codex with explicit model/effort for a detached review',
        'Use $braid:flow to list or run saved cross-harness workflows',
      ],
    },
  };
  writeCleanDirFile(
    path.join(bundleRoot, '.codex-plugin', 'plugin.json'),
    JSON.stringify(codexManifest, null, 2) + '\n'
  );

  const mcpJson = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      braid: {
        type: 'stdio',
        command: mcpCommand,
        cwd: './',
        ...(mcpArgs.length ? { args: mcpArgs } : {}),
      },
    },
  };
  writeCleanDirFile(path.join(bundleRoot, '.mcp.json'), JSON.stringify(mcpJson, null, 2) + '\n');
  return { mountedTargets, flowMounted };
}

function copyMarketplaceMcpFiles({ packageRoot, marketPluginRoot, braidBin, useLauncher }) {
  const pkgMcpDir = path.join(packageRoot, 'src', 'mcp');
  const fallbackMcpDir = path.join(PACKAGE_ROOT, 'src', 'mcp');
  const names = new Set([
    // Runtime modules the copied MCP server imports; must ship even if the sweep changes.
    'braid-mcp.mjs',
    'tools.mjs',
    'flow-tool.mjs',
    'exec.mjs',
    'in-process.mjs',
    'codex-app.mjs',
    'codex-view.mjs',
    ...(fs.existsSync(fallbackMcpDir)
      ? fs.readdirSync(fallbackMcpDir).filter((f) => f.endsWith('.mjs'))
      : []),
    ...(fs.existsSync(pkgMcpDir)
      ? fs.readdirSync(pkgMcpDir).filter((f) => f.endsWith('.mjs'))
      : []),
  ]);
  for (const name of names) {
    const primary = path.join(pkgMcpDir, name);
    const srcPath = fs.existsSync(primary) ? primary : path.join(fallbackMcpDir, name);
    writeCleanDirFile(path.join(marketPluginRoot, 'mcp', name), fs.readFileSync(srcPath, 'utf8'));
  }
  for (const asset of ['braid-board.js', 'braid-board.css']) {
    const src = path.join(PACKAGE_ROOT, 'src', 'ui', asset);
    writeCleanDirFile(path.join(marketPluginRoot, 'ui', asset), fs.readFileSync(src, 'utf8'));
  }
  writeCleanDirFile(
    path.join(marketPluginRoot, 'mcp', 'braid-runtime.json'),
    JSON.stringify({ braidBin }, null, 2) + '\n'
  );
  if (useLauncher) {
    const launcherPath = path.join(marketPluginRoot, 'mcp', 'run-mcp.sh');
    writeCleanDirFile(
      launcherPath,
      `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/braid-mcp.mjs"\n`
    );
    fs.chmodSync(launcherPath, 0o755);
  }
}

function runCodexPluginCmd(codexBin, subArgs, timeout) {
  const spawnCmd = buildSpawnCommand(codexBin, subArgs);
  return spawnSync(spawnCmd.cmd, spawnCmd.args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
  });
}

function registerCodexLocalMarketplace(codexBin, marketplaceRoot) {
  const registration = { attempted: true, ok: false, details: [] };
  // 同源 marketplace add 可重复执行，更新前卸载会在缓存被占用时丢失可用版本。
  const mAdd = runCodexPluginCmd(
    codexBin,
    ['--enable', 'plugins', 'plugin', 'marketplace', 'add', marketplaceRoot],
    15000
  );
  registration.details.push({
    step: 'marketplace_add',
    status: mAdd.status,
    stdout: (mAdd.stdout || '').trim(),
    stderr: (mAdd.stderr || mAdd.error?.message || '').trim(),
  });
  if (mAdd.status !== 0) return registration;
  const pAdd = runCodexPluginCmd(
    codexBin,
    ['--enable', 'plugins', 'plugin', 'add', 'braid@braid-local'],
    15000
  );
  registration.details.push({
    step: 'plugin_add',
    status: pAdd.status,
    stdout: (pAdd.stdout || '').trim(),
    stderr: (pAdd.stderr || pAdd.error?.message || '').trim(),
  });
  registration.ok = pAdd.status === 0;
  if (
    process.platform === 'win32' &&
    /failed to back up plugin cache entry:.*os error 5/iu.test(pAdd.stderr)
  ) {
    try {
      registration.recovery = recoverCodexCache(path.join(marketplaceRoot, 'plugins', 'braid'));
    } catch (error) {
      registration.details.push({ step: 'cache_recovery', status: 1, stderr: error.message });
    }
  }
  return registration;
}

function publishCodexBundle(marketplaceRoot, prepare, codexBin) {
  const plugins = path.join(marketplaceRoot, 'plugins');
  const live = path.join(plugins, 'braid');
  const previous = path.join(plugins, '.braid-previous');
  fs.mkdirSync(plugins, { recursive: true });
  return withStateLock(path.join(plugins, '.braid.lock'), () => {
    const cleanup = { recursive: true, force: true, maxRetries: 5 };
    if (fs.existsSync(previous)) {
      if (!fs.existsSync(live)) fs.renameSync(previous, live);
      else fs.rmSync(previous, cleanup);
    }
    const staging = fs.mkdtempSync(path.join(plugins, '.braid-install-'));
    try {
      const bundle = prepare(staging);
      if (fs.existsSync(live)) fs.renameSync(live, previous);
      try {
        fs.renameSync(staging, live);
      } catch (error) {
        if (fs.existsSync(previous)) fs.renameSync(previous, live);
        throw error;
      }
      const registration = codexBin
        ? registerCodexLocalMarketplace(codexBin, marketplaceRoot)
        : { attempted: false, ok: false, details: [] };
      if (
        registration.attempted &&
        !registration.ok &&
        !registration.recovery &&
        fs.existsSync(previous)
      ) {
        // CLI 更新失败时保留新版市场包供重试，旧版仍可由其缓存或备份恢复。
        registration.backup = previous;
      } else {
        fs.rmSync(previous, cleanup);
      }
      return { ...bundle, registration };
    } finally {
      fs.rmSync(staging, cleanup);
    }
  });
}

/**
 * Generate the Codex plugin bundle in `packageRoot` and local marketplace
 * (`~/.braid/codex-marketplace`).
 */
export function installForCodexHost({
  discovered,
  force = false,
  dryRun = false,
  config = null,
  braidBin = BRAID_BIN_PATH,
  registerWithCodexCli = true,
  packageRoot = PACKAGE_ROOT,
  marketplaceRoot = process.env.BRAID_CODEX_MARKETPLACE_DIR ||
    path.join(braidHomeDir(), 'codex-marketplace'),
}) {
  const effectiveConfig = config || loadEffectiveConfig().config;
  if (dryRun) {
    const mountedTargets = MOUNTABLE_TARGET_IDS.filter(
      (id) => force || (discovered[id]?.installed && isAgentEnabled(effectiveConfig, id))
    );
    const flowMounted = force || isAgentEnabled(effectiveConfig, 'flow');
    return {
      host: 'codex',
      dryRun: true,
      packageRoot,
      marketplaceRoot,
      skills: [
        ...mountedTargets.map((t) => `$braid:${t}`),
        ...(flowMounted ? ['$braid:flow'] : []),
        'braid:jobs',
      ],
      registration: { attempted: false, ok: false, details: [] },
      registration_status: 'prepared',
    };
  }
  const isSourceRepo = path.resolve(packageRoot) === path.resolve(PACKAGE_ROOT);
  guardPackageRootWrite(
    () =>
      writeCodexBundleAtRoot({
        bundleRoot: packageRoot,
        discovered,
        force: force || isSourceRepo,
        config: effectiveConfig,
        respectEnabled: !isSourceRepo,
        braidBin: '<skill-dir>/../../bin/braid.mjs',
      }),
    'codex plugin bundle'
  );

  const prepare = (marketPluginRoot) => {
    const useLauncher = process.platform !== 'win32';
    const bundle = writeCodexBundleAtRoot({
      bundleRoot: marketPluginRoot,
      discovered,
      force,
      config: effectiveConfig,
      respectEnabled: true,
      braidBin,
      mcpCommand: useLauncher ? './mcp/run-mcp.sh' : 'node',
      mcpArgs: useLauncher ? [] : ['mcp/braid-mcp.mjs'],
    });
    copyMarketplaceMcpFiles({ packageRoot, marketPluginRoot, braidBin, useLauncher });

    const marketplaceManifest = {
      name: 'braid-local',
      plugins: [{ name: 'braid', source: { source: 'local', path: './plugins/braid' } }],
    };
    writeCleanDirFile(
      path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'),
      JSON.stringify(marketplaceManifest, null, 2) + '\n'
    );

    return bundle;
  };
  const { mountedTargets, flowMounted, registration } = publishCodexBundle(
    marketplaceRoot,
    prepare,
    registerWithCodexCli && discovered.codex?.binary
  );
  const nextCommand =
    `codex --enable plugins plugin marketplace add "${marketplaceRoot}" && ` +
    'codex --enable plugins plugin add braid@braid-local';

  return {
    host: 'codex',
    packageRoot,
    marketplaceRoot,
    skills: [
      ...mountedTargets.map((t) => `$braid:${t}`),
      ...(flowMounted ? ['$braid:flow'] : []),
      'braid:jobs',
    ],
    registration,
    ...registrationReceipt({
      attempted: registration.attempted,
      ok: registration.ok,
      error: registrationFailureReason(registration, 'codex plugin registration failed'),
      nextCommand,
    }),
  };
}

function recordInstallManifest(results) {
  const manifestPath = installManifestPath();
  const manifest = readInstallManifest(manifestPath);
  for (const r of results) {
    manifest.hosts[r.host] = {
      installedAt: new Date().toISOString(),
      version: PACKAGE_VERSION,
      // The ledger records how far registration actually got; installedAt alone only means
      // files were written, which is exactly what must not read as "registered".
      registration_status: r.registration_status || 'prepared',
      ...(r.next_command ? { next_command: r.next_command } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(r.pluginDir ? { pluginDir: r.pluginDir } : {}),
      ...(r.marketplaceRoot ? { marketplaceRoot: r.marketplaceRoot } : {}),
      ...(r.packageRoot ? { packageRoot: r.packageRoot } : {}),
      ...(r.pluginRoot ? { pluginRoot: r.pluginRoot } : {}),
    };
  }
  return writeInstallManifest(manifest, manifestPath);
}

export function runInstall({
  host = 'all',
  force = false,
  dryRun = false,
  registerWithCodexCli = true,
  registerWithDshCli,
} = {}) {
  if (!dryRun) {
    try {
      syncDshClient();
    } catch {}
  }
  const configFile = dryRun
    ? { path: globalConfigFilePath(), created: !fs.existsSync(globalConfigFilePath()) }
    : ensureDefaultGlobalConfig();
  const discovered = discoverAllTargets();
  const pinned = {};
  for (const [id, info] of Object.entries(discovered)) {
    if (info.installed && info.binary) {
      pinned[id] = { binary: info.binary, version: info.version, phase: info.phase };
    }
  }
  const targetsPath = dryRun
    ? path.join(braidHomeDir(), 'targets.json')
    : savePinnedTargets(pinned);

  const shouldRun = (name) => host === 'all' || host === name;
  const doDshReg = registerWithDshCli !== undefined ? registerWithDshCli : host === 'dsh';
  const results = [];
  if (shouldRun('agy')) results.push(installForAgyHost({ discovered, force, dryRun }));
  if (shouldRun('codex')) {
    results.push(installForCodexHost({ discovered, force, dryRun, registerWithCodexCli }));
  }
  if (shouldRun('dsh')) {
    results.push(installForDshHost({ discovered, dryRun, registerWithDshCli: doDshReg }));
  }
  if (shouldRun('claude')) results.push(installForClaudeHost({ dryRun }));
  if (shouldRun('grok')) results.push(installForGrokHost({ dryRun }));

  const manifestPath = dryRun ? installManifestPath() : recordInstallManifest(results);
  return { dryRun, configFile, targetsPath, manifestPath, discovered, results };
}
