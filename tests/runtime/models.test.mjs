import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MODEL_TARGETS,
  MODELS_CACHE_TTL_MS,
  MODELS_CACHE_VERSION,
  MODELS_DEGRADED_CACHE_TTL_MS,
  discoverAllModels,
  discoverAllModelsAsync,
  discoverTargetModels,
  discoverTargetModelsAsync,
  effortsForTarget,
  parseAgyModels,
  parseClaudeModelCapabilities,
  parseCodexModelsCache,
  parseDshProfileModels,
  parseGrokConfigToml,
  parseGrokModelsOutput,
} from '../../src/model-catalog.mjs';
import {
  isAgentEnabled,
  loadEffectiveConfig,
  patchGlobalConfig,
  setGlobalConfigValue,
} from '../../src/config.mjs';

const AGY_OUTPUT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-pro-orchestrator\tGemini Pro Orchestrator',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  '',
].join('\n');

const DSH_YAML = [
  '- id: llm-pi-ai',
  '  name: magpie',
  '  config:',
  '    providers:',
  '      magpie:',
  '        displayName: magpie',
  '        models:',
  '          - id: group/deepseek-v4.1-flash',
  '            name: DeepSeek-V4.1-Flash · routing group',
  '            reasoningEfforts:',
  '              low: low',
  '              high: high',
  '              max: max',
  '          - id: group/hy4',
  '            name: Hy4 · routing group',
  '            reasoningEfforts:',
  '              high: high',
  '      other:',
  '        models:',
  '          - id: plain-model',
  '            name: Plain',
  '- id: agent-default-model',
  '  config:',
  '    provider: magpie',
  '',
].join('\n');

const DSH_SECOND_PROFILE_YAML = [
  '- id: llm-pi-ai',
  '  name: magpie',
  '  config:',
  '    providers:',
  '      aidock:',
  '        models:',
  '          - id: deepseek-v4-1-flash-261017',
  '            name: DeepSeek V4.1 Flash (Aidock)',
  '            reasoningEfforts:',
  '              low: low',
  '              high: high',
  '- id: agent-default-model',
  '  config:',
  '    provider: magpie',
  '',
].join('\n');

// The dsh target honours DSH_HOME, so isolate it the same way.
function withDshHome(root, fn) {
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-models-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const res = fn(dir, path.join(dir, 'models-cache.json'));
    if (res && typeof res.then === 'function') return res.finally(cleanup);
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function withTempHome(fn) {
  return withTempDir((home) => {
    const prevHome = process.env.BRAID_HOME;
    process.env.BRAID_HOME = home;
    try {
      return fn(home);
    } finally {
      if (prevHome === undefined) delete process.env.BRAID_HOME;
      else process.env.BRAID_HOME = prevHome;
    }
  });
}

test('parseAgyModels collapses per-effort variants into families', () => {
  const models = parseAgyModels(AGY_OUTPUT);
  const neon = models.find((m) => m.id === 'gemini-4-neon');
  assert.ok(neon);
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.label, 'Gemini 4 Neon');
  const carbon = models.find((m) => m.id === 'gemini-4-carbon');
  assert.deepEqual(carbon.efforts, ['medium', 'high']);
  const orchestrator = models.find((m) => m.id === 'gemini-pro-orchestrator');
  assert.deepEqual(orchestrator.efforts, []);
  assert.ok(models.some((m) => m.id === 'claude-opus-5-5'));
});

test('parseCodexModelsCache reads slug and display name', () => {
  const models = parseCodexModelsCache(
    JSON.stringify({ models: [{ slug: 'group/gpt-6.2-sol', display_name: 'GPT-6.2 Sol' }] })
  );
  assert.deepEqual(models, [
    { id: 'group/gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: effortsForTarget('codex') },
  ]);
});

test('parseCodexModelsCache skips entries codex hides from its picker', () => {
  const models = parseCodexModelsCache(
    JSON.stringify({
      models: [
        { slug: 'group/gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
        { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
      ],
    })
  );
  assert.deepEqual(
    models.map((model) => model.id),
    ['group/gpt-6.2-sol']
  );
});

test('discoverTargetModels re-reads codex catalogs instead of caching them', () =>
  withTempDir((home, cachePath) => {
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const file = path.join(codexHome, 'models_cache.json');
    const write = (slugs) =>
      fs.writeFileSync(file, JSON.stringify({ models: slugs.map((slug) => ({ slug })) }));
    write(['group/first']);
    const first = discoverTargetModels('codex', { cachePath, deps: { home } });
    assert.deepEqual(
      first.models.map((m) => m.id),
      ['group/first']
    );
    write(['group/second']);
    const second = discoverTargetModels('codex', { cachePath, deps: { home } });
    assert.equal(second.cached, false);
    assert.deepEqual(
      second.models.map((m) => m.id),
      ['group/second']
    );
  }));

test('parseDshProfileModels prefixes the provider and keeps declared efforts', () => {
  const { models } = parseDshProfileModels(DSH_YAML);
  const flash = models.find((m) => m.id === 'magpie/group/deepseek-v4.1-flash');
  assert.ok(flash, JSON.stringify(models));
  assert.deepEqual(flash.efforts, ['low', 'high', 'max']);
  assert.equal(flash.label, 'DeepSeek-V4.1-Flash · routing group');
  const hy4 = models.find((m) => m.id === 'magpie/group/hy4');
  assert.deepEqual(hy4.efforts, ['high']);
  // A provider without reasoningEfforts falls back to the native dsh set.
  const plain = models.find((m) => m.id === 'other/plain-model');
  assert.deepEqual(plain.efforts, ['off', 'low', 'high', 'max']);
});

test('discoverTargetModels merges every dsh profile and provider', () => {
  withTempDir((home) => {
    const root = path.join(home, '.dsh');
    const files = new Map([
      [path.join(root, 'profiles', 'desktop', 'cordis.patch.yml'), DSH_YAML],
      [path.join(root, 'profiles', 'headless', 'cordis.patch.yml'), DSH_SECOND_PROFILE_YAML],
    ]);
    const result = withDshHome(root, () =>
      discoverTargetModels('dsh', {
        cachePath: path.join(home, 'models-cache.json'),
        deps: {
          home,
          resolveBinary: () => null,
          run: () => ({ status: 0, stdout: '' }),
          readFile: (file) => {
            if (!files.has(file)) throw new Error(`missing ${file}`);
            return files.get(file);
          },
          readdir: () => [
            { name: 'desktop', isDirectory: () => true },
            { name: 'headless', isDirectory: () => true },
            { name: 'node_modules', isDirectory: () => true },
          ],
        },
      })
    );
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('magpie/group/hy4'), ids.join(','));
    assert.ok(ids.includes('aidock/deepseek-v4-1-flash-261017'), ids.join(','));
    assert.ok(ids.includes('deepseek-official/deepseek-flash'), ids.join(','));
    assert.match(result.source, /2 files/u);
  });
});

test('discoverTargetModels falls back to builtin dsh providers', () => {
  withTempDir((home) => {
    const result = withDshHome(path.join(home, '.dsh'), () =>
      discoverTargetModels('dsh', {
        cachePath: path.join(home, 'models-cache.json'),
        deps: {
          home,
          resolveBinary: () => null,
          run: () => ({ status: 0, stdout: '' }),
          readFile: () => {
            throw new Error('missing');
          },
          readdir: () => {
            throw new Error('missing');
          },
        },
      })
    );
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('deepseek-official/deepseek-flash'), ids.join(','));
    assert.ok(ids.includes('deepseek-official/deepseek-v4-pro'), ids.join(','));
    assert.match(result.warning, /builtin/u);
  });
});

test('discoverTargetModels reads claude settings and keeps the aliases', () => {
  withTempDir((home) => {
    const result = discoverTargetModels('claude', {
      cachePath: path.join(home, 'models-cache.json'),
      deps: {
        home,
        resolveBinary: () => null,
        run: () => ({ status: 0, stdout: '' }),
        readFile: (file) => {
          if (file.includes('.claude') && file.endsWith('settings.json')) {
            return JSON.stringify({
              model: 'claude-sonnet-5-5',
              availableModels: ['opus', 'haiku'],
            });
          }
          throw new Error(`missing ${file}`);
        },
      },
    });
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('opus'), ids.join(','));
    assert.ok(ids.includes('haiku'), ids.join(','));
    assert.ok(ids.includes('claude-sonnet-5-5'), ids.join(','));
    assert.ok(ids.includes('fable'), ids.join(','));
    assert.equal(result.source, 'claude settings');
  });
});

test('discoverTargetModels reads claude modelPicker options, env models, and capabilities', () => {
  withTempDir((home, cachePath) => {
    const claudeDir = path.join(home, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'group/deepseek-v4.1-flash[1m]',
        env: {
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'group/deepseek-v4.1-flash[1m]',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'group/hy4',
          ANTHROPIC_MODEL: 'custom/proxy-model',
          CLAUDE_CODE_MODEL_CAPABILITIES:
            'group/deepseek-v4.1-flash=effort,xhigh_effort,max_effort;group/hy4=effort',
        },
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            {
              model: 'group/deepseek-v4.1-flash[1m]',
              label: 'DeepSeek-V4.1-Flash · routing group',
            },
            { model: 'group/hy4', label: 'Hy4.1 flash · routing group' },
            { model: 'opus', label: 'DeepSeek-V4.1-Flash · routing group (Opus)' },
            { model: 'haiku', label: 'Hy4.1 flash (Haiku)' },
          ],
        },
      })
    );
    const result = discoverTargetModels('claude', {
      cachePath,
      deps: { home, resolveBinary: () => null },
    });
    assert.equal(result.source, 'claude settings');
    const byId = Object.fromEntries(result.models.map((m) => [m.id, m]));
    assert.equal(
      byId['group/deepseek-v4.1-flash[1m]']?.label,
      'DeepSeek-V4.1-Flash · routing group'
    );
    assert.deepEqual(byId['group/deepseek-v4.1-flash[1m]']?.efforts, [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    assert.equal(byId['group/hy4']?.label, 'Hy4.1 flash · routing group');
    assert.deepEqual(byId['group/hy4']?.efforts, ['low', 'medium', 'high']);
    assert.equal(byId.opus?.label, 'DeepSeek-V4.1-Flash · routing group (Opus)');
    assert.deepEqual(byId.haiku?.efforts, ['low', 'medium', 'high']);
    assert.ok(byId['custom/proxy-model'], 'env ANTHROPIC_MODEL should be discovered');
    assert.equal(byId.fable, undefined, 'replaceBuiltInOptions should suppress undeclared aliases');
    assert.equal(parseClaudeModelCapabilities('a=effort').get('a')?.join(','), 'low,medium,high');

    // Bare `model` in settings.local.json must not clobber friendly label from settings.json.
    fs.writeFileSync(
      path.join(claudeDir, 'settings.local.json'),
      JSON.stringify({ model: 'group/deepseek-v4.1-flash[1m]' })
    );
    const merged = discoverTargetModels('claude', {
      cachePath,
      deps: { home, resolveBinary: () => null },
    });
    assert.equal(
      merged.models.find((m) => m.id === 'group/deepseek-v4.1-flash[1m]')?.label,
      'DeepSeek-V4.1-Flash · routing group'
    );
  });
});

test('discoverTargetModels caches and honours refresh', () => {
  withTempDir((home) => {
    const cachePath = path.join(home, 'models-cache.json');
    let calls = 0;
    const deps = {
      home,
      resolveBinary: () => '/fake/agy',
      run: () => {
        calls += 1;
        return { status: 0, stdout: AGY_OUTPUT };
      },
      readFile: (p) => fs.readFileSync(p, 'utf8'),
    };
    const first = discoverTargetModels('agy', { cachePath, deps, now: 1000 });
    assert.equal(first.cached, false);
    assert.equal(calls, 1);
    const second = discoverTargetModels('agy', { cachePath, deps, now: 2000 });
    assert.equal(second.cached, true);
    assert.equal(calls, 1);
    const refreshed = discoverTargetModels('agy', { cachePath, deps, now: 3000, refresh: true });
    assert.equal(refreshed.cached, false);
    assert.equal(calls, 2);
  });
});

test('discoverTargetModels treats the agy probe as authoritative over aliases', () => {
  withTempDir((home) => {
    const result = discoverTargetModels('agy', {
      cachePath: path.join(home, 'models-cache.json'),
      deps: {
        home,
        resolveBinary: () => '/fake/agy',
        run: () => ({ status: 0, stdout: 'gemini-4-carbon-high\tGemini 4 Carbon (High)\n' }),
        readFile: () => {
          throw new Error('missing');
        },
      },
    });
    // agy no longer offers the families braid still aliases; the picker must not show them.
    assert.deepEqual(
      result.models.map((model) => model.id),
      ['gemini-4-carbon']
    );
  });
});

test('discoverTargetModels ignores a cache written by an older braid', () => {
  withTempDir((home) => {
    const cachePath = path.join(home, 'models-cache.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        targets: {
          agy: {
            source: 'agy models',
            fetched_at: 5000,
            models: [{ id: 'gemini-3.8-flash', label: 'gemini-3.8-flash', efforts: [] }],
          },
        },
      })
    );
    let calls = 0;
    const result = discoverTargetModels('agy', {
      cachePath,
      now: 6000,
      deps: {
        home,
        resolveBinary: () => '/fake/agy',
        run: () => {
          calls += 1;
          return { status: 0, stdout: AGY_OUTPUT };
        },
        readFile: (p) => fs.readFileSync(p, 'utf8'),
      },
    });
    assert.equal(result.cached, false);
    assert.equal(calls, 1);
    assert.ok(!result.models.some((model) => model.id === 'gemini-3.8-flash'));
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).version, MODELS_CACHE_VERSION);
  });
});

test('discoverTargetModels degrades to a warning instead of throwing', () => {
  withTempDir((home) => {
    const cachePath = path.join(home, 'models-cache.json');
    const result = discoverTargetModels('agy', {
      cachePath,
      deps: {
        home,
        resolveBinary: () => '/fake/agy',
        run: () => ({ status: 1, stdout: '' }),
        readFile: () => {
          throw new Error('missing');
        },
      },
    });
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('gemini-4-neon'));
    assert.match(result.warning, /agy models failed/u);
  });
});

test('discoverTargetModels reads the codex catalog plus the configured model', () => {
  withTempDir((home) => {
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      'model = "group/only-in-config"\n\n[model_providers.custom]\nname = "magpie"\n'
    );
    fs.writeFileSync(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'group/gpt-6.2-sol', display_name: 'GPT 6.2 Sol' }] })
    );
    const result = discoverTargetModels('codex', {
      cachePath: path.join(home, 'models-cache.json'),
      deps: { home },
    });
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('group/gpt-6.2-sol'));
    assert.ok(ids.includes('group/only-in-config'));
    assert.ok(result.source.endsWith('models_cache.json'));
  });
});

test('discoverTargetModels keeps builtin codex ids when no catalog exists', () => {
  withTempDir((home) => {
    const result = discoverTargetModels('codex', {
      cachePath: path.join(home, 'models-cache.json'),
      deps: { home, resolveBinary: () => null },
    });
    const ids = result.models.map((model) => model.id);
    assert.ok(ids.includes('gpt-6.2-sol'));
    assert.match(result.warning, /no codex model catalog/u);
  });
});

test('discoverTargetModels only caches probe-based targets', () =>
  withTempDir((home, cachePath) => {
    const deps = { home, resolveBinary: () => null, run: () => ({ status: 1, stdout: '' }) };
    for (const target of ['codex', 'dsh', 'claude']) {
      discoverTargetModels(target, { cachePath, deps });
      assert.equal(discoverTargetModels(target, { cachePath, deps }).cached, false);
    }
    for (const target of ['agy', 'grok']) {
      discoverTargetModels(target, { cachePath, deps });
      assert.equal(discoverTargetModels(target, { cachePath, deps }).cached, true);
    }
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cachePath, 'utf8')).targets).sort(), [
      'agy',
      'grok',
    ]);
  }));

test('discoverAllModels returns an envelope with every requested target', () =>
  withTempDir((home, cachePath) => {
    const result = discoverAllModels({
      targets: ['claude'],
      cachePath,
      deps: { home, resolveBinary: () => null, run: () => ({ status: 0, stdout: '' }) },
    });
    assert.equal(result.ok, true);
    assert.ok(result.targets.claude?.models.some((model) => model.id === 'sonnet'));
  }));

test('discoverTargetModels supports grok settings and builtin models', () => {
  assert.ok(MODEL_TARGETS.includes('grok'));
  assert.deepEqual(effortsForTarget('grok'), ['low', 'medium', 'high', 'xhigh', 'max']);
  withTempDir((home, cachePath) => {
    const deps = { home, resolveBinary: () => null };
    const fallback = discoverTargetModels('grok', { cachePath, deps });
    assert.equal(fallback.source, 'grok aliases');
    assert.ok(fallback.models.some((m) => m.id === 'grok-4.7'));
    assert.ok(fallback.models.some((m) => m.id === 'grok-4.7-build-fast'));

    const grokDir = path.join(home, '.grok');
    fs.mkdirSync(grokDir, { recursive: true });
    fs.writeFileSync(
      path.join(grokDir, 'settings.json'),
      JSON.stringify({ model: 'grok-custom', availableModels: ['grok-extra'] })
    );
    fs.writeFileSync(
      path.join(grokDir, 'config.json'),
      JSON.stringify({ availableModels: ['grok-cfg'] })
    );
    const live = discoverTargetModels('grok', { cachePath, deps });
    const ids = live.models.map((m) => m.id);
    assert.equal(live.source, 'grok settings');
    for (const id of ['grok-custom', 'grok-extra', 'grok-cfg', 'grok-4.7']) {
      assert.ok(ids.includes(id), ids.join(','));
    }
  });
});

test('parseGrokConfigToml and parseGrokModelsOutput parse custom TOML and CLI output', () => {
  const toml = [
    '[model."magpie/runtime/grok-4.7"]',
    'model = "runtime/grok-4.7"',
    'name = "Grok 4.7 #1 · RunTime" # trailing comment',
    'reasoning_efforts = ["low", "medium", "high", "xhigh"]',
    '',
    '[model."magpie/runtime/grok-4.7".notice]',
    'name = "should-not-overwrite"',
    '',
    '[model.local-llama]',
    "name = 'Local Llama'",
    'reasoning_efforts = [',
    '  "low",',
    '  "bogus",',
    '  "high",',
    ']',
    '',
    '[model.broken-array]',
    'name = "Broken"',
    'reasoning_efforts = "high"',
    '',
    '[models]',
    'default = "magpie/runtime/grok-4.7"',
  ].join('\n');
  const cfg = parseGrokConfigToml(toml);
  assert.equal(cfg.defaultModel, 'magpie/runtime/grok-4.7');
  assert.deepEqual(cfg.models, [
    {
      id: 'magpie/runtime/grok-4.7',
      label: 'Grok 4.7 #1 · RunTime',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    },
    { id: 'local-llama', label: 'Local Llama', efforts: ['low', 'high'] },
    { id: 'broken-array', label: 'Broken', efforts: null },
  ]);

  const cliOut = [
    "Model 'magpie/runtime/grok-4.7' is using its own API key.",
    '',
    'Default model: magpie/runtime/grok-4.7',
    '',
    'Available models:',
    '  - grok-4.6',
    '  - grok-4.5',
    '  * magpie/runtime/grok-4.7 (default)',
  ].join('\n');
  assert.deepEqual(parseGrokModelsOutput(cliOut), {
    defaultModel: 'magpie/runtime/grok-4.7',
    models: ['grok-4.6', 'grok-4.5', 'magpie/runtime/grok-4.7'],
  });
});

test('discoverTargetModels merges grok config.toml with probe and live cache overlay', () =>
  withTempDir((home, cachePath) => {
    const grokDir = path.join(home, '.grok');
    fs.mkdirSync(grokDir, { recursive: true });
    const configFile = path.join(grokDir, 'config.toml');
    fs.writeFileSync(
      configFile,
      [
        '[model."magpie/runtime/grok-4.7"]',
        'name = "Grok 4.7 · RunTime"',
        'reasoning_efforts = ["low", "medium", "high", "xhigh"]',
        '[models]',
        'default = "magpie/runtime/grok-4.7"',
      ].join('\n')
    );
    let calls = 0;
    const deps = {
      home,
      resolveBinary: (t) => (t === 'grok' ? '/fake/grok' : null),
      run: () => {
        calls += 1;
        return {
          status: 0,
          stdout: [
            'Default model: magpie/runtime/grok-4.7',
            'Available models:',
            '  - grok-4.6',
            '  - grok-4.5',
            '  * magpie/runtime/grok-4.7 (default)',
          ].join('\n'),
        };
      },
    };
    const probed = discoverTargetModels('grok', { cachePath, deps, now: 1000 });
    assert.equal(probed.source, 'grok models');
    assert.equal(calls, 1);
    assert.deepEqual(
      probed.models.map((m) => m.id),
      ['magpie/runtime/grok-4.7', 'grok-4.6', 'grok-4.5']
    );
    assert.equal(probed.models[0].label, 'Grok 4.7 · RunTime');
    assert.deepEqual(probed.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);

    // Adding a third-party model to config.toml must appear immediately even on a warm cache hit.
    fs.appendFileSync(
      configFile,
      '\n[model.proxied-claude]\nname = "Proxied Claude"\nreasoning_efforts = ["low", "high"]\n'
    );
    const cached = discoverTargetModels('grok', { cachePath, deps, now: 2000 });
    assert.equal(cached.cached, true);
    assert.equal(calls, 1);
    const added = cached.models.find((m) => m.id === 'proxied-claude');
    assert.deepEqual(added, {
      id: 'proxied-claude',
      label: 'Proxied Claude',
      efforts: ['low', 'high'],
    });

    // Removing a previously configured model invalidates the warm cache and re-probes cleanly.
    fs.writeFileSync(configFile, '[models]\ndefault = "grok-4.6"\n');
    const afterRemove = discoverTargetModels('grok', { cachePath, deps, now: 3000 });
    assert.equal(afterRemove.cached, false);
    assert.equal(calls, 2);
  }));

test('degraded agy cache expires after MODELS_DEGRADED_CACHE_TTL_MS while healthy lasts 6h', () =>
  withTempDir((home, cachePath) => {
    let calls = 0;
    let healthy = false;
    const deps = {
      home,
      resolveBinary: () => '/fake/agy',
      run: () => {
        calls += 1;
        return healthy ? { status: 0, stdout: AGY_OUTPUT } : { status: 1, stdout: '' };
      },
    };
    const t0 = 1000;
    const first = discoverTargetModels('agy', { cachePath, deps, now: t0 });
    assert.equal(first.cached, false);
    assert.match(first.warning, /agy models failed/u);
    const soon = discoverTargetModels('agy', {
      cachePath,
      deps,
      now: t0 + MODELS_DEGRADED_CACHE_TTL_MS - 1,
    });
    assert.equal(soon.cached, true);
    assert.equal(calls, 1);

    healthy = true;
    const t1 = t0 + MODELS_DEGRADED_CACHE_TTL_MS;
    const recovered = discoverTargetModels('agy', { cachePath, deps, now: t1 });
    assert.equal(recovered.cached, false);
    assert.equal(recovered.warning, undefined);
    assert.equal(calls, 2);

    const freshNow = t1 + MODELS_DEGRADED_CACHE_TTL_MS * 10;
    assert.equal(discoverTargetModels('agy', { cachePath, deps, now: freshNow }).cached, true);
    assert.equal(calls, 2);

    const expiredNow = t1 + MODELS_CACHE_TTL_MS;
    assert.equal(discoverTargetModels('agy', { cachePath, deps, now: expiredNow }).cached, false);
    assert.equal(calls, 3);
  }));

test('discoverTargetModelsAsync deduplicates in-flight probes and fast warms cache', () =>
  withTempDir(async (home) => {
    let calls = 0;
    let release;
    const makeDeps = () => ({
      home,
      resolveBinary: () => '/fake/agy',
      runAsync: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = () => resolve({ status: 0, stdout: AGY_OUTPUT });
        });
      },
    });
    const cacheA = path.join(home, 'cache-a.json');
    const depsA = makeDeps();
    const p1 = discoverTargetModelsAsync('agy', { cachePath: cacheA, deps: depsA, now: 1000 });
    const p2 = discoverTargetModelsAsync('agy', { cachePath: cacheA, deps: depsA, now: 1000 });
    assert.equal(calls, 1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.equal(r1.source, 'agy models');
    assert.equal(r2.source, 'agy models');

    calls = 0;
    const cacheB = path.join(home, 'cache-b.json');
    const depsB = makeDeps();
    const fastRes = await discoverAllModelsAsync({
      targets: ['agy', 'claude'],
      fast: true,
      cachePath: cacheB,
      deps: depsB,
      now: 1000,
    });
    assert.equal(fastRes.ok, true);
    assert.equal(fastRes.targets.claude.pending_probe, undefined);
    assert.ok(fastRes.targets.claude.models.some((m) => m.id === 'sonnet'));
    assert.equal(fastRes.targets.agy.pending_probe, true);
    assert.equal(fastRes.targets.agy.cached, false);
    assert.equal(fastRes.targets.agy.source, 'agy aliases');
    assert.equal(calls, 1);

    const optsB = { cachePath: cacheB, deps: depsB, now: 1000 };
    const joined = discoverTargetModelsAsync('agy', { ...optsB, refresh: true });
    assert.equal(calls, 1);
    release();
    assert.equal((await joined).source, 'agy models');

    const warmed = await discoverTargetModelsAsync('agy', { ...optsB, fast: true, now: 2000 });
    assert.equal(warmed.cached, true);
    assert.equal(warmed.pending_probe, undefined);
    assert.equal(warmed.source, 'agy models');
    assert.equal(calls, 1);
  }));

test('setGlobalConfigValue merges sparsely, deletes on null, and keeps a backup', () => {
  withTempHome((home) => {
    const file = path.join(home, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({ defaults: { codex: { model: 'sol' } }, custom: { keep: true } }) + '\n'
    );

    setGlobalConfigValue('defaults.dsh.model=wb');
    let parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.defaults.dsh.model, 'wb');
    assert.equal(parsed.defaults.codex.model, 'sol');
    assert.deepEqual(parsed.custom, { keep: true });
    assert.ok(fs.existsSync(`${file}.bak`));

    setGlobalConfigValue('mappings.dsh.zflash=magpie/group/zglm-5.3-flash');
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.mappings.dsh.zflash, 'magpie/group/zglm-5.3-flash');

    setGlobalConfigValue('defaults.dsh.model=null');
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.defaults.dsh, undefined);

    assert.throws(() => setGlobalConfigValue('bogus.dsh.model=x'), /invalid config group/u);
    assert.throws(() => setGlobalConfigValue('defaults.nope.model=x'), /unknown target/u);
    assert.throws(() => setGlobalConfigValue('defaults.dsh.unknown=x'), /invalid defaults key/u);
    assert.throws(() => setGlobalConfigValue('defaults.dsh.model'), /invalid assignment/u);
  });
});

test('patchGlobalConfig and setGlobalConfigValue handle grok, agents, and limits', () => {
  withTempHome((home) => {
    setGlobalConfigValue('defaults.grok.model=fast');
    setGlobalConfigValue('agents.grok.enabled=false');
    assert.throws(() => setGlobalConfigValue('agents.flow.enabled=false'), /unknown target/u);

    const loaded1 = loadEffectiveConfig({ workspaceRoot: home });
    assert.equal(loaded1.config.defaults.grok.model, 'fast');
    assert.equal(isAgentEnabled(loaded1.config, 'grok'), false);
    assert.equal(isAgentEnabled(loaded1.config, 'codex'), true);

    patchGlobalConfig({
      maxRetainedJobs: 120,
      timeouts: { send: '90m', ask: '3m' },
      ui: { groupThreads: false, notifyOnFinish: true },
      agents: { grok: { enabled: true }, claude: { enabled: false } },
    });

    const loaded2 = loadEffectiveConfig({ workspaceRoot: home });
    assert.equal(loaded2.config.maxRetainedJobs, 120);
    assert.equal(loaded2.config.timeouts.send, '90m');
    assert.equal(loaded2.config.ui.groupThreads, false);
    assert.equal(loaded2.config.ui.notifyOnFinish, true);
    assert.equal(isAgentEnabled(loaded2.config, 'grok'), true);
    assert.equal(isAgentEnabled(loaded2.config, 'claude'), false);
    assert.equal(loaded2.overrides.maxRetainedJobs.scope, 'global');

    patchGlobalConfig({ maxRetainedJobs: null, agents: { claude: null } });
    const loaded3 = loadEffectiveConfig({ workspaceRoot: home });
    assert.equal(loaded3.config.maxRetainedJobs, 50);
    assert.equal(isAgentEnabled(loaded3.config, 'claude'), true);

    assert.throws(() => patchGlobalConfig({ maxRetainedJobs: 0 }), /invalid maxRetainedJobs/u);
    assert.throws(
      () => patchGlobalConfig({ agents: { nope: { enabled: false } } }),
      /unknown agent/u
    );
  });
});

test('transient models command failure preserves fresh agy and grok catalogs', async () =>
  withTempDir(async (home, cachePath) => {
    for (const target of ['agy', 'grok']) {
      const deps = {
        home,
        resolveBinary: () => '/fake/' + target,
        runAsync: async () => ({
          status: 0,
          stdout: target === 'agy' ? AGY_OUTPUT : 'Available models:\n  - grok-4.7\n',
        }),
      };
      const opts = { cachePath, deps };
      const valid = await discoverTargetModelsAsync(target, { ...opts, now: 1000 });
      assert.equal(valid.warning, undefined);
      deps.runAsync = async () => {
        throw new Error('temporary outage');
      };
      const failed = await discoverTargetModelsAsync(target, { ...opts, refresh: true, now: 2000 });
      assert.ok(failed.warning);
      assert.equal(failed.retryable, true);
      const cached = await discoverTargetModelsAsync(target, { ...opts, now: 3000 });
      assert.equal(cached.cached, true);
      assert.equal(cached.fetched_at, valid.fetched_at);
      assert.equal(cached.source, valid.source);
    }
  }));

test('08-A: concurrent probes keep order, isolate errors, guard cache and refresh', async () =>
  withTempDir(async (home, cachePath) => {
    const started = [];
    const gates = {};
    const calls = { agy: 0, grok: 0 };
    const deps = {
      home,
      resolveBinary: (t) => `/fake/${t}`,
      runAsync: (bin) => {
        const target = path.basename(bin);
        started.push(target);
        calls[target] = (calls[target] || 0) + 1;
        return new Promise((resolve) => {
          gates[target] = resolve;
        });
      },
      readFile: (p) => {
        if (String(p).includes('claude')) throw new Error('claude disk error');
        return fs.readFileSync(p, 'utf8');
      },
    };
    const pending = discoverAllModelsAsync({
      targets: ['agy', 'grok', 'codex'],
      cachePath,
      deps,
      now: 1000,
    });
    await Promise.resolve();
    assert.deepEqual(started.sort(), ['agy', 'grok'], 'both slow probes start in parallel');

    // Release in reverse order: output order must stay ['agy','grok','codex'].
    gates.grok({
      status: 0,
      stdout: 'Available models:\n  - grok-4.7\n  - grok-4.7-build-fast\n',
    });
    gates.agy({ status: 0, stdout: AGY_OUTPUT });
    const res = await pending;
    assert.deepEqual(Object.keys(res.targets), ['agy', 'grok', 'codex']);
    assert.equal(res.targets.agy.source, 'agy models');
    assert.equal(res.targets.grok.source, 'grok models');
    const saved = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.deepEqual(Object.keys(saved.targets).sort(), ['agy', 'grok']);

    // Warm cache hit does not re-probe; expired cache triggers a fresh probe.
    const warm = await discoverTargetModelsAsync('agy', { cachePath, deps, now: 2000 });
    assert.equal(warm.cached, true);
    assert.equal(calls.agy, 1);

    // Explicit refresh at a later timestamp starts a new generation; slow older probe loses.
    let releaseSlow;
    let releaseFast;
    let agyRuns = 0;
    const raceDeps = {
      home,
      resolveBinary: () => '/fake/agy',
      runAsync: () => {
        agyRuns += 1;
        if (agyRuns === 1) {
          return new Promise((resolve) => {
            releaseSlow = () => resolve({ status: 0, stdout: '  Old Model (old-model)  \n' });
          });
        }
        return new Promise((resolve) => {
          releaseFast = () => resolve({ status: 0, stdout: AGY_OUTPUT });
        });
      },
    };
    const raceCache = path.join(home, 'race-cache.json');
    const slow = discoverTargetModelsAsync('agy', {
      cachePath: raceCache,
      deps: raceDeps,
      now: 1000,
    });
    const fastRefresh = discoverTargetModelsAsync('agy', {
      cachePath: raceCache,
      deps: raceDeps,
      now: 2000,
      refresh: true,
    });
    assert.equal(agyRuns, 2);
    releaseFast();
    const freshOut = await fastRefresh;
    assert.equal(freshOut.source, 'agy models');
    releaseSlow();
    await slow;
    const afterRace = JSON.parse(fs.readFileSync(raceCache, 'utf8'));
    assert.equal(afterRace.targets.agy.fetched_at, 2000);
    assert.ok(afterRace.targets.agy.models.some((m) => m.id === 'gemini-4-neon'));
    assert.ok(!afterRace.targets.agy.models.some((m) => m.id === 'old-model'));

    // Third target throwing an error preserves valid results from other targets & stays retryable.
    const errRes = await discoverAllModelsAsync({
      targets: ['agy', 'grok'],
      cachePath: path.join(home, 'err-cache.json'),
      now: 5000,
      deps: {
        home,
        resolveBinary: (t) => `/fake/${t}`,
        runAsync: async (bin) => {
          if (path.basename(bin) === 'grok') throw new Error('grok crashed');
          return { status: 0, stdout: AGY_OUTPUT };
        },
      },
    });
    assert.equal(errRes.targets.agy.source, 'agy models');
    assert.ok(errRes.targets.grok.warning);

    // Hidden/deferred target skips subprocess unless explicitly refreshed or targeted.
    let deferredCalls = 0;
    const defCache = path.join(home, 'defer-cache.json');
    const deferred = await discoverAllModelsAsync({
      targets: ['agy', 'grok'],
      deferTargets: new Set(['grok']),
      cachePath: defCache,
      now: 5000,
      deps: {
        home,
        resolveBinary: (t) => `/fake/${t}`,
        runAsync: async () => {
          deferredCalls += 1;
          return { status: 0, stdout: AGY_OUTPUT };
        },
      },
    });
    assert.equal(deferredCalls, 1);
    assert.equal(deferred.targets.grok.deferred, true);
    assert.equal(deferred.targets.grok.pending_probe, undefined);

    // Async probe throwing (source: 'error') must not clobber valid cache or leave tmp files.
    const preserveCache = path.join(home, 'preserve-cache.json');
    const valid = await discoverTargetModelsAsync('agy', {
      cachePath: preserveCache,
      now: 10_000,
      deps: {
        home,
        resolveBinary: () => '/fake/agy',
        runAsync: async () => ({ status: 0, stdout: AGY_OUTPUT }),
      },
    });
    assert.equal(valid.source, 'agy models');
    assert.ok(valid.models.length > 0);

    const errored = await discoverTargetModelsAsync('agy', {
      cachePath: preserveCache,
      now: 11_000,
      refresh: true,
      deps: {
        home,
        resolveBinary: () => {
          throw new Error('unexpected probe crash');
        },
      },
    });
    assert.equal(errored.source, 'error');
    assert.equal(errored.retryable, true);
    assert.deepEqual(errored.models, []);

    const recovered = await discoverTargetModelsAsync('agy', {
      cachePath: preserveCache,
      now: 12_000,
      deps: {
        home,
        resolveBinary: () => '/fake/agy',
        runAsync: async () => {
          throw new Error('should serve preserved valid cache');
        },
      },
    });
    assert.equal(recovered.cached, true);
    assert.equal(recovered.source, 'agy models');
    assert.equal(recovered.models.length, valid.models.length);
    const tmpLeftovers = fs
      .readdirSync(home)
      .filter((name) => name.startsWith('preserve-cache.json.tmp-'));
    assert.deepEqual(tmpLeftovers, []);
  }));
