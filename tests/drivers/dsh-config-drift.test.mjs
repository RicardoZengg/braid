import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectDshConfigDrift, formatDshConfigDriftLines } from '../../src/dsh-config-drift.mjs';

function patch(providers = [], model = null) {
  const catalog = providers.length
    ? `providers:\n${providers.map((id) => `  ${id}: {}`).join('\n')}\n`
    : '';
  return (
    catalog +
    (model
      ? `- id: agent-default-model\n  config:\n` +
        `    provider: ${model.provider}\n    model: ${model.model}\n`
      : '')
  );
}

function fixture(t, files = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-dsh-drift-'));
  const snapshots = [];
  for (const [profile, text] of Object.entries(files)) {
    const file = path.join(
      dshHome,
      ...(profile === 'root' ? [] : ['profiles', profile]),
      'cordis.patch.yml'
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    snapshots.push([file, text, fs.statSync(file).mtimeMs]);
  }
  t.after(() => {
    try {
      for (const [file, text, mtime] of snapshots) {
        assert.equal(fs.readFileSync(file, 'utf8'), text);
        assert.equal(fs.statSync(file).mtimeMs, mtime);
      }
    } finally {
      fs.rmSync(dshHome, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  return { dshHome };
}

const desktopModel = { provider: 'custom', model: 'desktop-model' };

test('absent DSH installation and matching profiles have no drift', (t) => {
  const opts = fixture(t);
  const absent = detectDshConfigDrift({
    dshHome: path.join(opts.dshHome, 'absent'),
    braidConfig: { defaults: { dsh: { provider: 'custom' } } },
  });
  assert.equal(absent.ok, true);
  assert.equal(absent.desktop.exists, false);
  assert.deepEqual(formatDshConfigDriftLines(absent), []);
  const matching = fixture(t, {
    desktop: patch(['custom'], desktopModel),
    headless: patch(['custom'], desktopModel),
  });
  assert.equal(detectDshConfigDrift(matching).ok, true);
});

test('missing headless profile points to exact paths and never writes DSH files', (t) => {
  const opts = fixture(t, { desktop: patch(['custom'], desktopModel) });
  const report = detectDshConfigDrift(opts);
  assert.deepEqual(
    report.findings.map((f) => f.code),
    ['headless_profile_missing']
  );
  assert.equal(report.findings[0].severity, 'warn');
  const output = formatDshConfigDriftLines(report).join('\n');
  assert.match(output, /--profile headless/);
  assert.ok(output.includes(report.desktop.path));
  assert.ok(output.includes(report.headless.path));
  assert.equal(fs.existsSync(report.headless.path), false);
});

test('root providers cover desktop; missing providers are listed without secrets', (t) => {
  const opts = fixture(t, {
    desktop: patch(['root-covered', 'custom', 'other']) + 'unrelated:\n  ignored: {}\n',
    headless: patch(['other']),
    root: patch(['root-covered']),
  });
  const report = detectDshConfigDrift(opts);
  assert.deepEqual(report.desktop.providers, ['root-covered', 'custom', 'other']);
  assert.deepEqual(
    report.findings.map((f) => f.code),
    ['missing_headless_providers']
  );
  assert.deepEqual(report.findings[0].details.missing_providers, ['custom']);
  assert.equal(
    detectDshConfigDrift(
      fixture(t, {
        desktop: patch(['custom']),
        root: patch(['custom']),
      })
    ).ok,
    true
  );
});

test('default model drift compares both provider and model and honors root fallback', (t) => {
  for (const headlessModel of [
    null,
    { ...desktopModel, model: 'other' },
    { ...desktopModel, provider: 'other' },
  ]) {
    const report = detectDshConfigDrift(
      fixture(t, {
        desktop: patch(['custom'], desktopModel),
        headless: patch(['custom'], headlessModel),
      })
    );
    assert.deepEqual(
      report.findings.map((f) => f.code),
      ['default_model_mismatch']
    );
    assert.deepEqual(report.findings[0].details.desktop, desktopModel);
    assert.deepEqual(report.findings[0].details.headless, headlessModel);
  }
  assert.equal(
    detectDshConfigDrift(
      fixture(t, {
        desktop: patch(['custom'], desktopModel),
        headless: '',
        root: patch(['custom'], desktopModel),
      })
    ).ok,
    true
  );
});

test('configured custom provider must be available in root or headless', (t) => {
  const opts = fixture(t, { desktop: patch(['custom']), headless: '' });
  const braidConfig = { defaults: { dsh: { provider: 'custom' } } };
  const report = detectDshConfigDrift({ ...opts, braidConfig });
  assert.ok(report.findings.some((f) => f.code === 'configured_provider_missing_in_headless'));
  assert.equal(
    detectDshConfigDrift({ ...fixture(t), braidConfig }).findings[0].code,
    'configured_provider_missing_in_headless'
  );
  assert.equal(
    detectDshConfigDrift({ ...fixture(t, { root: patch(['custom']) }), braidConfig }).ok,
    true
  );
  assert.equal(
    detectDshConfigDrift({
      ...fixture(t),
      braidConfig: { defaults: { dsh: { provider: 'deepseek-official' } } },
    }).ok,
    true
  );
});

test('provider parsing is CRLF safe and ignores comments, nested keys and credentials', (t) => {
  const report = detectDshConfigDrift(
    fixture(t, {
      desktop:
        'providers: # catalog\r\n  "custom":\r\n    apiKey: SECRET\r\n' +
        "\r\n  # comment\r\n  'other': {}\r\nsettings:\r\n  ignored: {}\r\n",
      headless: patch(['custom', 'other']),
    })
  );
  assert.equal(report.ok, true);
  assert.deepEqual(report.desktop.providers, ['custom', 'other']);
  assert.ok(!JSON.stringify(report).includes('SECRET'));

  const fourSpace = detectDshConfigDrift(
    fixture(t, {
      desktop: 'providers:\n    four-space:\n        apiKey: X\n',
      headless: 'providers:\n    four-space:\n        models: []\n',
    })
  );
  assert.equal(fourSpace.ok, true);
  assert.deepEqual(fourSpace.headless.providers, ['four-space']);
});
