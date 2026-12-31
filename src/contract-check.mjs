import { spawnSync } from 'node:child_process';
import { getAgentSpec, mapAgentSpecs } from './agent-registry.mjs';
import { excerpt } from './observation.mjs';
import { buildSpawnCommand } from './targets.mjs';
import { invokeNativeCoreAction } from './native-core.mjs';

const DEFAULT_HELP_PROBE_TIMEOUT_MS = 5000;

/**
 * Zero-token offline CLI flag contracts verified against `--help` output.
 * Detects upstream CLI breaking flag changes immediately without accounts or API calls.
 */
export const CLI_CONTRACT_SPECS = mapAgentSpecs((spec) => spec.contract);

function formatProbeFailure(r) {
  const exitLabel = r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
  const raw = (r.stderr || '').trim() || (r.stdout || '').trim();
  if (!raw) return exitLabel;
  return `${exitLabel}: ${excerpt(raw.replace(/\s+/g, ' '), 240).text}`;
}

function runHelpProbe(binary, probeArgs, timeout) {
  const spawnCmd = buildSpawnCommand(binary, probeArgs);
  const r = spawnSync(spawnCmd.cmd, spawnCmd.args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
  });
  if (r.error) {
    return { ok: false, output: '', error: r.error.message };
  }
  if (r.status !== 0) {
    return { ok: false, output: '', error: formatProbeFailure(r) };
  }
  const output = `${r.stdout || ''}\n${r.stderr || ''}`;
  return { ok: true, output, error: null };
}

export function checkTargetCliContract(targetId, binary) {
  const probes = CLI_CONTRACT_SPECS[targetId];
  if (!probes) {
    return {
      ok: false,
      probes_checked: 0,
      verified_flags: 0,
      missing_flags: [],
      error: `unknown target ${targetId}`,
    };
  }
  if (!binary) {
    return {
      ok: false,
      probes_checked: 0,
      verified_flags: 0,
      missing_flags: [],
      error: 'binary not installed',
    };
  }

  const missingFlags = [];
  let verifiedFlags = 0;
  const timeoutMs = getAgentSpec(targetId)?.helpProbeTimeoutMs ?? DEFAULT_HELP_PROBE_TIMEOUT_MS;

  for (const probe of probes) {
    const res = runHelpProbe(binary, probe.args, timeoutMs);
    if (!res.ok) {
      return {
        ok: false,
        probes_checked: probes.length,
        verified_flags: verifiedFlags,
        missing_flags: missingFlags,
        error: `probe \`${targetId} ${probe.args.join(' ')}\` failed: ${res.error}`,
      };
    }
    const { requiredFlags } = probe;
    const decision = invokeNativeCoreAction('cli_contract', { requiredFlags, output: res.output });
    const missing = decision
      ? decision.missing
      : requiredFlags.filter((flag) => !res.output.includes(flag));
    verifiedFlags += requiredFlags.length - missing.length;
    for (const flag of missing) missingFlags.push(`${probe.args.join(' ')}: ${flag}`);
  }

  return {
    ok: missingFlags.length === 0,
    probes_checked: probes.length,
    verified_flags: verifiedFlags,
    missing_flags: missingFlags,
    error: null,
  };
}

export function checkAllInstalledContracts(discovered) {
  const contracts = {};
  let allOk = true;
  for (const [id, info] of Object.entries(discovered)) {
    if (!info?.installed || !info.driverReady) continue;
    const report = checkTargetCliContract(id, info.binary);
    contracts[id] = report;
    if (!report.ok) allOk = false;
  }
  return { allOk, contracts };
}
