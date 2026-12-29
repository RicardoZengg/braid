import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkAllInstalledContracts } from '../contract-check.mjs';
import { applyDoctorFixes, inspectLocalHygiene } from '../doctor-hygiene.mjs';
import { detectDshConfigDrift, formatDshConfigDriftLines } from '../dsh-config-drift.mjs';
import { getDriver, listActiveTargetIds } from '../drivers/index.mjs';
import { getHostSpec } from '../host-registry.mjs';
import { INSTALLABLE_HOSTS, runInstall, runUninstall } from '../installer.mjs';
import { excerpt } from '../observation.mjs';
import {
  buildSpawnCommand,
  braidHomeDir,
  discoverAllTargets,
  globalConfigFilePath,
  loadEffectiveConfig,
  resolveEffectivePermissions,
  setGlobalConfigValue,
  trajectoryConfigFilePath,
  workspaceTrajectoryDir,
  writeConfigTemplate,
} from '../targets.mjs';
import { discoverAllModelsAsync, MODEL_TARGETS } from '../model-catalog.mjs';
import { die } from '../cli-args.mjs';
import { repoRoot } from '../job-store.mjs';
import {
  applyBraidUpdate,
  checkForUpdate,
  detectStaleConfigOverrides,
  detectInstallMode,
  formatUpdateStatusLine,
  RELEASES_PAGE_URL,
} from '../update-check.mjs';

function pingTarget(targetId, binary, config) {
  const driver = getDriver(targetId);
  const resolvedCfg = driver.resolveConfig({ kind: 'ask', config });
  const workspace = repoRoot();
  const permissions = resolveEffectivePermissions(config, targetId);
  const inv = driver.buildInvocation({
    kind: 'ask',
    prompt: 'Reply with the exact word OK and nothing else.',
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    timeout: '45s',
    workspace,
    readonly: true,
    permissions,
  });
  const cwd = inv.cwd || workspace;
  const spawnCmd = buildSpawnCommand(binary, inv.args, process.platform, process.env, cwd);
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(spawnCmd.cmd, spawnCmd.args, {
      cwd,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
      stdio: [inv.stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({ ok: false, latency_ms: Date.now() - t0, error: 'ping timed out after 45s' });
    }, 45000);
    if (inv.stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(inv.stdinText, 'utf8');
    }
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, latency_ms: Date.now() - t0, error: err.message });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        const out = driver.parseForegroundOutput({ stdout, stderr, exitCode: code ?? 1 });
        resolve({
          ok: true,
          latency_ms: Date.now() - t0,
          model: resolvedCfg.model,
          reply: excerpt((out.response || '').trim(), 80).text,
        });
      } catch (err) {
        resolve({ ok: false, latency_ms: Date.now() - t0, error: excerpt(err.message, 240).text });
      }
    });
  });
}

function formatTargetStatusLabel(info) {
  if (!info.installed) return 'NOT FOUND';
  return info.driverReady ? 'READY' : 'DETECTED (Phase 2)';
}

function formatContractLine(c) {
  if (c.ok) return `OK (${c.verified_flags} flags across ${c.probes_checked} --help probe(s))`;
  return c.error ? `FAILED (${c.error})` : `DRIFT (missing: ${c.missing_flags.join(', ')})`;
}

function printDoctorTargetBlock(id, info, contractReport, pingReport) {
  const statusLabel = formatTargetStatusLabel(info);
  const versionSuffix = info.version ? ` (${info.version})` : '';
  process.stdout.write(
    `  ${id.padEnd(8)} ${statusLabel.padEnd(20)} ${info.binary || '-'}${versionSuffix}\n`
  );
  if (contractReport)
    process.stdout.write(`           contract: ${formatContractLine(contractReport)}\n`);
  if (pingReport) {
    const model = pingReport.model || 'default';
    const msg = pingReport.ok
      ? `OK in ${pingReport.latency_ms}ms [${model}] -> "${pingReport.reply}"`
      : `FAILED (${pingReport.error})`;
    process.stdout.write(`           ping: ${msg}\n`);
  }
}

function printStaleOverridesWarning(staleOverrides) {
  if (!staleOverrides?.length) return;
  process.stdout.write(
    '\nWarning: global/repo config pins legacy model defaults that override newer built-ins:\n'
  );
  for (const item of staleOverrides) {
    process.stdout.write(
      `  - ${item.key} = ${JSON.stringify(item.current_value)} ` +
        `(builtin: ${JSON.stringify(item.builtin_value)}; from ${item.source})\n`
    );
  }
  process.stdout.write(
    '  Reset global config to sparse `{}` with: braid config --init --global --force\n'
  );
}

function printDoctorFixes(report) {
  const verb = report.dry_run ? '[dry-run] Would fix' : 'Fixed';
  const field = report.dry_run ? 'matched' : 'removed';
  const entries = report.dry_run ? 'matched_entries' : 'removed_entries';
  process.stdout.write(
    `\n${verb} ${report.empty_trajectories[field].length} empty trajectories, ` +
      `${report.stale_locks[field].length} stale locks, ` +
      `${report.job_artifacts[field].length} job artifacts, ` +
      `${report.dead_repo_indexes[entries]} dead repo-index entries.\n`
  );
  for (const line of report.manual_guidance) process.stdout.write(`  ${line}\n`);
}

export async function cmdDoctor(opts) {
  const discovered = discoverAllTargets();
  const { config, overrides } = loadEffectiveConfig({
    workspaceRoot: repoRoot(),
    explicitConfigPath: opts.config,
  });
  const staleOverrides = detectStaleConfigOverrides(overrides);
  const dshDrift = detectDshConfigDrift({ braidConfig: config });
  const fix = Boolean(opts.fix);
  const fixReport = fix ? applyDoctorFixes(repoRoot(), { dryRun: Boolean(opts.dryRun) }) : null;
  const contractCheck = opts.check ? checkAllInstalledContracts(discovered) : null;
  if (contractCheck && !contractCheck.allOk) process.exitCode = 1;

  const updateInfo = await checkForUpdate({
    offline: Boolean(opts.offline || (opts.fix && opts.dryRun)),
    config,
  });
  const hygiene = inspectLocalHygiene(repoRoot());
  const pings = {};
  if (opts.ping) {
    const active = listActiveTargetIds().filter((id) => discovered[id]?.installed);
    await Promise.all(
      active.map(async (id) => {
        pings[id] = await pingTarget(id, discovered[id].binary, config);
      })
    );
  }
  if (opts.json) {
    const out = {
      targets: discovered,
      update: updateInfo,
      hygiene,
      stale_overrides: staleOverrides,
      dsh_config_drift: dshDrift,
      ...(fixReport ? { fixes: fixReport } : {}),
      ...(contractCheck
        ? { contracts_ok: contractCheck.allOk, contracts: contractCheck.contracts }
        : {}),
      ...(opts.ping ? { pings } : {}),
    };
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }

  process.stdout.write('braid doctor — Target Harness Inventory\n\n');
  for (const [id, info] of Object.entries(discovered)) {
    printDoctorTargetBlock(id, info, contractCheck?.contracts?.[id], pings[id]);
  }
  process.stdout.write(`\n  update   ${formatUpdateStatusLine(updateInfo)}\n`);
  if (updateInfo.update_available) {
    const currentHost = opts.host || process.env.BRAID_HOST || 'agy';
    const mode = detectInstallMode({ currentHost, targetVersion: updateInfo.latest_version });
    process.stdout.write(`           upgrade:  ${mode.upgrade_command}\n`);
    process.stdout.write(`           releases: ${RELEASES_PAGE_URL}\n`);
  }
  const kb = (hygiene.trajectory_bytes / 1024).toFixed(1);
  process.stdout.write(
    `  hygiene  jobs=${hygiene.jobs.total} (running=${hygiene.jobs.running}, ` +
      `crashed=${hygiene.jobs.crashed}, archived=${hygiene.jobs.archived}) ` +
      `worktrees=${hygiene.managed_worktrees.total} ` +
      `pending_artifacts=${hygiene.pending_artifacts} ` +
      `lock=${hygiene.state_lock.stale ? 'STALE' : 'ok'} storage=${kb}KB\n`
  );
  printStaleOverridesWarning(staleOverrides);
  if (!dshDrift.ok) process.stdout.write(`\n${formatDshConfigDriftLines(dshDrift).join('\n')}\n`);
  if (fixReport) printDoctorFixes(fixReport);
}

export async function cmdUpdate(opts = {}) {
  const { config } = loadEffectiveConfig({ explicitConfigPath: opts.config });
  const currentHost = opts.host || process.env.BRAID_HOST || 'agy';
  const info = await checkForUpdate({
    force: true,
    ignoreConfigDisable: true,
    timeoutMs: 4000,
    config,
  });
  const mode = detectInstallMode({ currentHost, targetVersion: info.latest_version });
  const snapshot = {
    current_version: info.current_version,
    latest_version: info.latest_version,
    update_available: info.update_available,
    install_mode: mode.install_mode,
    can_auto_update: mode.can_auto_update,
    upgrade_command: mode.upgrade_command,
    releases_url: RELEASES_PAGE_URL,
    ...(info.error ? { error: info.error } : {}),
  };
  if (opts.check) {
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: info.ok, ...snapshot }, null, 2) + '\n');
      return;
    }
    process.stdout.write(`braid update — current v${snapshot.current_version}\n`);
    process.stdout.write(`  latest:   ${snapshot.latest_version || '(unknown)'}\n`);
    const status = snapshot.update_available
      ? 'update available'
      : info.ok
        ? 'up to date'
        : info.error || 'check failed';
    process.stdout.write(`  status:   ${status}\n`);
    process.stdout.write(`  mode:     ${snapshot.install_mode}\n`);
    process.stdout.write(`  upgrade:  ${snapshot.upgrade_command}\n`);
    process.stdout.write(`  releases: ${snapshot.releases_url}\n`);
    return;
  }
  if (!info.ok || !info.update_available) {
    if (opts.json) {
      process.stdout.write(
        JSON.stringify({ ok: info.ok, applied: false, ...snapshot }, null, 2) + '\n'
      );
      return;
    }
    process.stdout.write(
      info.ok
        ? `braid is up to date (v${snapshot.current_version}).\n`
        : `update check failed: ${info.error || 'offline'}\n`
    );
    return;
  }
  const res = await applyBraidUpdate({ targetVersion: info.latest_version, currentHost });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ...snapshot, ...res }, null, 2) + '\n');
    return;
  }
  if (res.ok) {
    process.stdout.write(
      `Updated braid ${res.previous_version} -> ${res.target_version} (${res.host}).\n` +
        'Restart your host to load the new version.\n'
    );
    return;
  }
  if (res.downgraded) {
    process.stdout.write(`Automatic update unavailable (${res.reason}).\n`);
    process.stdout.write(`Run manually:\n  ${res.upgrade_command}\n`);
    process.stdout.write(`Releases: ${RELEASES_PAGE_URL}\n`);
    return;
  }
  process.stdout.write(`Update failed: ${res.error || 'unknown error'}\n`);
}

function resolveInitConfigPath(opts, root) {
  const scopes = [opts.global, opts.workspace, opts.trajectory].filter(Boolean);
  if (scopes.length > 1) {
    die('cannot combine `--global`, `--workspace`, and `--trajectory` in `braid config --init`');
  }
  if (opts.workspace) return path.join(root, '.braid', 'config.json');
  if (opts.trajectory) return trajectoryConfigFilePath(root);
  return globalConfigFilePath();
}

function printConfigOverridesSummary(overrides) {
  const entries = Object.entries(overrides || {});
  if (!entries.length) {
    process.stdout.write('active overrides:  none (all effective values from builtin)\n');
    return;
  }
  process.stdout.write('active overrides:\n');
  for (const [key, info] of entries) {
    process.stdout.write(
      `  - ${key} = ${JSON.stringify(info.value)} (${info.scope}: ${info.source})\n`
    );
  }
}

export async function cmdModels(opts) {
  const requested = opts.to ? [String(opts.to).trim().toLowerCase()] : undefined;
  if (requested && !MODEL_TARGETS.includes(requested[0])) {
    die(`unknown target "${opts.to}"; expected ${MODEL_TARGETS.join(', ')}`);
  }
  const result = await discoverAllModelsAsync({
    targets: requested,
    refresh: Boolean(opts.refresh),
    fast: Boolean(opts.fast && !opts.refresh),
  });
  if (opts.json) {
    const { config } = loadEffectiveConfig({
      workspaceRoot: repoRoot(),
      explicitConfigPath: opts.config,
    });
    process.stdout.write(
      JSON.stringify({ ...result, defaults: config.defaults, mappings: config.mappings }, null, 2) +
        '\n'
    );
    return;
  }
  for (const targetId of requested || MODEL_TARGETS) {
    const info = result.targets[targetId];
    if (!info) continue;
    if (!info.models.length) {
      const why = info.error || info.warning || 'no models discovered';
      process.stdout.write(`${targetId}: unavailable (${why})\n`);
      continue;
    }
    const cached = info.cached ? ', cached' : '';
    process.stdout.write(`${targetId} (${info.source}${cached})\n`);
    for (const model of info.models) {
      const label = model.label && model.label !== model.id ? `  ${model.label}` : '';
      const efforts = model.efforts.length ? `  [${model.efforts.join('|')}]` : '';
      process.stdout.write(`  - ${model.id}${label}${efforts}\n`);
    }
  }
}

export function cmdConfig(opts) {
  const root = repoRoot();
  if (opts._[0] === 'set') {
    const assignments = opts._.slice(1);
    if (!assignments.length) {
      die('config set needs <group>.<target>.<key>=<value>');
    }
    const applied = [];
    for (const assignment of assignments) {
      try {
        applied.push(setGlobalConfigValue(assignment));
      } catch (err) {
        die(err.message);
      }
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, applied }, null, 2) + '\n');
      return;
    }
    for (const entry of applied) {
      const shown = entry.value === null ? '(deleted)' : entry.value;
      process.stdout.write(
        `${entry.group}.${entry.target}.${entry.key} = ${shown}  -> ${entry.path}\n`
      );
    }
    return;
  }
  if (opts.init) {
    const targetFile = resolveInitConfigPath(opts, root);
    if (fs.existsSync(targetFile) && !opts.force) {
      die(`config file already exists at ${targetFile} (pass --force to overwrite)`);
    }
    writeConfigTemplate(targetFile);
    if (opts.json) {
      process.stdout.write(JSON.stringify({ initialized: targetFile }, null, 2) + '\n');
    } else {
      process.stdout.write(`Initialized sparse braid config -> ${targetFile}\n`);
    }
    return;
  }

  const { config, loadedFiles, sources, overrides, provenance } = loadEffectiveConfig({
    workspaceRoot: root,
    explicitConfigPath: opts.config,
  });
  const staleOverrides = detectStaleConfigOverrides(overrides);
  const payload = {
    home_dir: braidHomeDir(),
    trajectory_dir: workspaceTrajectoryDir(root),
    loaded_files: loadedFiles,
    sources,
    provenance,
    overrides,
    stale_overrides: staleOverrides,
    effective_config: config,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  process.stdout.write(`braid home:       ${payload.home_dir}\n`);
  process.stdout.write(`trajectory dir:    ${payload.trajectory_dir}\n`);
  const loadedLabel = loadedFiles.length ? loadedFiles.join(' -> ') : '(built-in defaults only)';
  process.stdout.write(`loaded configs:    ${loadedLabel}\n`);
  printConfigOverridesSummary(overrides);
  printStaleOverridesWarning(staleOverrides);
  process.stdout.write(
    'init / reset:      braid config --init [--global | --workspace | --trajectory] --force\n\n'
  );
  process.stdout.write(JSON.stringify(config, null, 2) + '\n');
}

function formatRegistrationStatus(r) {
  if (r.registration_status === 'registered') return 'registered';
  if (r.registration_status === 'prepared') return 'prepared (dry-run)';
  if (r.registration_status === 'failed') return `FAILED: ${r.error || 'see --json'}`;
  return 'manual step required';
}

// Anything not registered/prepared gets its own clearly separated block, so `install --host all`
// can never read as "everything registered" at a glance.
export function printNextStepCommands(results) {
  const pending = results.filter(
    (r) => r.registration_status === 'manual_step_required' || r.registration_status === 'failed'
  );
  if (!pending.length) return;
  const lines = ['', '--- Next step commands (registration not complete) ---'];
  for (const r of pending) {
    lines.push(`  ${r.host}: ${r.next_command || r.installCommands?.join(' && ') || '(none)'}`);
    if (r.error) lines.push(`    reason: ${r.error}`);
  }
  lines.push('');
  process.stdout.write(lines.join('\n') + '\n');
}

export const HOST_RECEIPT_FORMATTERS = Object.freeze({
  agy: (r, prefix) =>
    `${prefix}Antigravity host bundle -> ${r.pluginDir}\n` +
    `  skills: ${r.skills.join(', ')}\n` +
    `  registration: ${formatRegistrationStatus(r)}\n`,
  codex: (r, prefix) => {
    let text =
      `${prefix}Codex host bundle -> ${r.packageRoot} (marketplace: ${r.marketplaceRoot})\n` +
      `  skills: ${r.skills.join(', ')}\n` +
      `  codex plugin registration: ${formatRegistrationStatus(r)}\n`;
    if (r.registration?.recovery) {
      const { verified, updated, removed } = r.registration.recovery;
      const removedPart = removed ? `, ${removed} removed` : '';
      text +=
        `  Existing Codex cache restored: ${updated} updated${removedPart}, ` +
        `${verified} verified.\n`;
    }
    return text;
  },
  dsh: (r, prefix) =>
    `${prefix}DeepSeek Harness bundle -> ${r.packageRoot}\n` +
    `  dsh plugin registration: ${formatRegistrationStatus(r)}\n` +
    `  install command: ${r.installCommands[1]}\n`,
  manifest: (r, prefix) =>
    `${prefix}${r.host} plugin manifests -> ${r.pluginRoot}\n` +
    `  install: ${r.installCommands.join(' && ')}\n` +
    `  registration: ${formatRegistrationStatus(r)}\n`,
});

export function printInstallResult(r, prefix = '') {
  const receiptKind = getHostSpec(r?.host)?.receiptKind;
  const formatter =
    receiptKind && Object.hasOwn(HOST_RECEIPT_FORMATTERS, receiptKind)
      ? HOST_RECEIPT_FORMATTERS[receiptKind]
      : null;
  if (formatter) process.stdout.write(formatter(r, prefix));
}

export function cmdInstall(opts) {
  const host = (opts.host || 'all').toLowerCase();
  const valid = ['all', ...INSTALLABLE_HOSTS];
  if (!valid.includes(host)) {
    die(`invalid --host "${opts.host}" (expected ${valid.join('|')})`);
  }
  const dryRun = Boolean(opts.dryRun);
  const outcome = runInstall({
    host,
    force: Boolean(opts.force),
    dryRun,
    registerWithCodexCli: !opts.noCodexCli,
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    return;
  }

  const prefix = dryRun ? '[dry-run] Would install ' : 'Installed ';
  if (outcome.configFile) {
    const verb = dryRun ? '[dry-run] Config' : outcome.configFile.created ? 'Created' : 'Verified';
    process.stdout.write(`${verb} global config -> ${outcome.configFile.path}\n`);
  }
  process.stdout.write(
    `${dryRun ? '[dry-run] Would pin' : 'Pinned'} discovered target binaries -> ` +
      `${outcome.targetsPath}\n`
  );
  for (const r of outcome.results) printInstallResult(r, prefix);
  printNextStepCommands(outcome.results);
  if (!dryRun) {
    const { overrides } = loadEffectiveConfig({ workspaceRoot: repoRoot() });
    printStaleOverridesWarning(detectStaleConfigOverrides(overrides));
  }
}

export function cmdUninstall(opts) {
  const host = (opts.host || 'all').toLowerCase();
  const valid = ['all', ...INSTALLABLE_HOSTS];
  if (!valid.includes(host)) {
    die(`invalid --host "${opts.host}" (expected ${valid.join('|')})`);
  }
  const dryRun = Boolean(opts.dryRun);
  const outcome = runUninstall({
    host,
    dryRun,
    registerWithCli: !opts.noCodexCli,
    discovered: discoverAllTargets(),
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(outcome, null, 2) + '\n');
    return;
  }
  const tag = dryRun ? '[dry-run] ' : '';
  for (const r of outcome.results) {
    if (r.path) {
      const state = r.removed ? (dryRun ? 'would remove' : 'removed') : 'not installed';
      process.stdout.write(`${tag}${r.host}: ${state} (${r.path})\n`);
    } else if (r.manualCommand) {
      const state = r.removed ? 'removed via CLI' : `run \`${r.manualCommand}\``;
      process.stdout.write(`${tag}${r.host}: ${state}\n`);
    }
  }
}

function openBrowserUrl(targetUrl) {
  try {
    const cmd =
      process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin'
          ? 'open'
          : 'xdg-open';
    const child = spawn(cmd, [targetUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

export async function cmdUi(opts) {
  const { startSidecarServer } = await import('../sidecar/server.mjs');
  const rawPort = opts.port !== undefined ? Number(opts.port) : 0;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    die(`invalid --port "${opts.port}" (expected 0..65535)`);
  }
  const workspace = repoRoot();
  const token = randomBytes(16).toString('hex');
  const started = await startSidecarServer({
    port: rawPort,
    token,
    workspaceFallback: workspace,
    quiet: true,
    strictReadAuth: true,
  });
  const q = new URLSearchParams({ view: 'sidebar', token, workspace });
  const uiUrl = `${started.url}/?${q.toString()}`;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: true, url: uiUrl, port: started.port }) + '\n');
  } else {
    process.stdout.write(`Braid workbench running -> ${uiUrl}\nPress Ctrl+C to stop.\n`);
  }
  if (!opts.noOpen) openBrowserUrl(uiUrl);
  await new Promise((resolve) => {
    const stop = () => void started.close().finally(resolve);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
