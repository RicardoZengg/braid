import fs from 'node:fs';
import path from 'node:path';
import { invokeNativeCoreAction } from './native-core.mjs';
import { dshHomeDir, extractDshAgentDefaultModelFromText } from './drivers/dsh-protocol.mjs';

function leadingIndentWidth(line) {
  const match = /^([ \t]*)/u.exec(line);
  return match ? match[1].replace(/\t/gu, '  ').length : 0;
}

function parseProviderIds(text) {
  const providers = new Set();
  let providersIndent = -1;
  let entryIndent = -1;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = leadingIndentWidth(line);
    if (/^providers:\s*(?:#.*)?$/u.test(trimmed)) {
      providersIndent = indent;
      entryIndent = -1;
      continue;
    }
    if (providersIndent < 0) continue;
    if (indent <= providersIndent) {
      providersIndent = -1;
      entryIndent = -1;
      continue;
    }
    if (entryIndent < 0) entryIndent = indent;
    if (indent !== entryIndent) continue;
    const match = /^(?:"([^"]+)"|'([^']+)'|([^\s:'"]+)):\s*(?:.*)$/u.exec(trimmed);
    const id = match ? (match[1] ?? match[2] ?? match[3]) : null;
    if (id && id !== 'providers') providers.add(id);
  }
  return [...providers];
}

function readProfile(file) {
  const result = { exists: fs.existsSync(file), path: file, default_model: null, providers: [] };
  if (!result.exists) return result;
  try {
    const text = fs.readFileSync(file, 'utf8');
    result.default_model = extractDshAgentDefaultModelFromText(text);
    result.providers = parseProviderIds(text);
  } catch {}
  return result;
}

function driftPolicy({ desktop, headless, root, provider, homeExists }) {
  const available = new Set([...headless.providers, ...root.providers]);
  const missing = desktop.providers.filter((provider) => !available.has(provider));
  const a = desktop.default_model;
  const b = headless.default_model;
  const modelMissing = a && !b && !root.default_model;
  const codes = [];
  if (desktop.exists && headless.exists) {
    if (missing.length) codes.push('missing_headless_providers');
    if (modelMissing || (a && b && (a.provider !== b.provider || a.model !== b.model)))
      codes.push('default_model_mismatch');
  } else if (desktop.exists && (missing.length || modelMissing))
    codes.push('headless_profile_missing');
  if (provider && provider !== 'deepseek-official' && !available.has(provider) && homeExists)
    codes.push('configured_provider_missing_in_headless');
  return { codes, missing };
}

function profileFindings(desktop, headless, root, { codes, missing }) {
  const hint = `Compare ${desktop.path} with ${headless.path}; shared settings go in ${root.path}.`;
  if (codes.includes('headless_profile_missing')) {
    return [
      {
        code: 'headless_profile_missing',
        severity: 'warn',
        message:
          'braid runs dsh --profile headless; desktop-only providers/models are unavailable.',
        hint,
        details: { missing_providers: missing, desktop: desktop.default_model },
      },
    ];
  }
  const findings = [];
  if (codes.includes('missing_headless_providers'))
    findings.push({
      code: 'missing_headless_providers',
      severity: 'warn',
      message:
        'Custom desktop providers unavailable to dsh --profile headless: ' +
        `${missing.join(', ')}.`,
      hint,
      details: { missing_providers: missing },
    });
  const a = desktop.default_model;
  const b = headless.default_model;
  if (codes.includes('default_model_mismatch')) {
    findings.push({
      code: 'default_model_mismatch',
      severity: 'warn',
      message:
        `DSH defaults differ: desktop=${JSON.stringify(a)}, headless=${JSON.stringify(b)}; ` +
        'braid uses --profile headless.',
      hint,
      details: { desktop: a, headless: b, root: root.default_model },
    });
  }
  return findings;
}

export function detectDshConfigDrift({ dshHome = dshHomeDir(), braidConfig = null } = {}) {
  const root = readProfile(path.join(dshHome, 'cordis.patch.yml'));
  const desktop = readProfile(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'));
  const headless = readProfile(path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'));
  const provider = braidConfig?.defaults?.dsh?.provider ?? null;
  const facts = { desktop, headless, root, provider, homeExists: fs.existsSync(dshHome) };
  const decision = invokeNativeCoreAction('dsh_drift', facts) ?? driftPolicy(facts);
  const findings = profileFindings(desktop, headless, root, decision);
  if (decision.codes.includes('configured_provider_missing_in_headless')) {
    findings.push({
      code: 'configured_provider_missing_in_headless',
      severity: 'warn',
      message: `braid defaults.dsh.provider=${provider} is unavailable to dsh --profile headless.`,
      hint: `Define it in ${headless.path} or ${root.path}; desktop config is ${desktop.path}.`,
      details: { provider, desktop_has_provider: desktop.providers.includes(provider) },
    });
  }
  return { ok: findings.length === 0, dsh_home: dshHome, desktop, headless, root, findings };
}

export function formatDshConfigDriftLines(report) {
  if (report.ok) return [];
  return [
    'Warning: DSH desktop/headless config drift:',
    ...report.findings.flatMap((finding) => [`  - ${finding.message}`, `    ${finding.hint}`]),
  ];
}
