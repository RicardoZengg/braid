import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDshProfileModels } from '../../src/model-catalog.mjs';

test('parseDshProfileModels handles dedent after reasoningEfforts and provider scoping', () => {
  const yaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    provider: fallback',
    '    providers:',
    '      "quoted-provider":',
    '        models:',
    '          - id: quoted-model',
    '            reasoningEfforts:',
    '              low: low',
    '              max: max',
    '            name: Quoted Model',
    '    models:',
    '      - id: top-model',
    '        name: Top Level',
    '',
  ].join('\n');
  const { models } = parseDshProfileModels(yaml);

  const quoted = models.find((m) => m.id === 'quoted-provider/quoted-model');
  assert.ok(quoted, JSON.stringify(models));
  assert.deepEqual(quoted.efforts, ['low', 'max']);
  // A `name:` dedented out of `reasoningEfforts:` must still be parsed.
  assert.equal(quoted.label, 'Quoted Model');

  // Leaving the providers block resets the current provider instead of leaking it.
  const top = models.find((m) => m.id === 'fallback/top-model');
  assert.ok(top, JSON.stringify(models));
  assert.equal(top.label, 'Top Level');
});
