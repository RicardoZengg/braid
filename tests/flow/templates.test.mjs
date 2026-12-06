import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadFlowModule } from '../../src/flow/loader.mjs';
import { validateStagedWorkflowDefinition } from '../../src/flow/staged.mjs';
import { FLOW_TEMPLATE_IDS, initFlowTemplate } from '../../src/flow/templates.mjs';
import { runBraidInHome, withTempWorkspace } from '../helpers/sidebar.mjs';

test('flow init lists templates as text and JSON', async () => {
  await withTempWorkspace(({ repo, home }) => {
    const text = runBraidInHome(['flow', 'init'], { cwd: repo, home });
    assert.equal(text.code, 0, text.stderr);
    for (const id of FLOW_TEMPLATE_IDS) assert.ok(text.stdout.includes(id));
    const json = runBraidInHome(['flow', 'init', '--json'], { cwd: repo, home });
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(
      JSON.parse(json.stdout).map((template) => template.id),
      FLOW_TEMPLATE_IDS
    );
  });
});

test('flow init pr-review loads, protects existing edits, and accepts --force', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const args = ['flow', 'init', 'pr-review'];
    const created = runBraidInHome(args, { cwd: repo, home });
    assert.equal(created.code, 0, created.stderr);
    const file = path.join(repo, '.braid', 'flows', 'pr-review', 'flow.mjs');
    assert.ok(created.stdout.includes(file));
    assert.match(created.stdout, /braid flow pr-review --wait --prompt/u);
    assert.equal((await loadFlowModule(file)).kind, 'functional');
    const original = fs.readFileSync(file, 'utf8');
    assert.match(
      original,
      /from '@ricardozengg\/braid\/flow'/u,
      'scaffolds must use the scoped specifier'
    );
    fs.writeFileSync(file, '// custom edit\n');
    const refused = runBraidInHome(args, { cwd: repo, home });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /--force/u);
    assert.equal(fs.readFileSync(file, 'utf8'), '// custom edit\n');
    const forced = runBraidInHome([...args, '--force', '--json'], { cwd: repo, home });
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(JSON.parse(forced.stdout).overwritten, true);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });
});

test('flow init bugfix-tdd loads an approved writable fix with explicit verification', async () => {
  await withTempWorkspace(async ({ repo, home }) => {
    const created = runBraidInHome(['flow', 'init', 'bugfix-tdd', '--json'], { cwd: repo, home });
    assert.equal(created.code, 0, created.stderr);
    const file = path.join(repo, '.braid', 'flows', 'bugfix-tdd', 'flow.mjs');
    assert.equal(JSON.parse(created.stdout).filePath, file);
    const loaded = await loadFlowModule(file);
    assert.equal(loaded.kind, 'staged');
    const { stages } = validateStagedWorkflowDefinition(loaded.workflow);
    assert.deepEqual(
      stages.map((stage) => stage.key),
      ['reproduce', 'fix', 'review']
    );
    assert.equal(stages[1].requiresApproval, true);
    assert.equal(stages[1].tasks[0].readonly, false);
    assert.equal(stages[1].tasks[0].verify, 'npm test');
    assert.equal(stages[0].tasks[0].readonly, true);
    assert.equal(stages[2].tasks[0].readonly, true);
    assert.notEqual(stages[1].tasks[0].target, stages[2].tasks[0].target);
  });
});

test('flow init validates names and supports global custom names', async () => {
  await withTempWorkspace(({ repo, home }) => {
    const created = runBraidInHome(
      ['flow', 'init', 'pr-review', 'my-review', '--global', '--json'],
      { cwd: repo, home }
    );
    assert.equal(created.code, 0, created.stderr);
    const result = JSON.parse(created.stdout);
    assert.equal(result.scope, 'global');
    assert.equal(result.overwritten, false);
    assert.equal(result.filePath, path.join(home, 'flows', 'my-review', 'flow.mjs'));
    assert.ok(fs.existsSync(result.filePath));
    assert.throws(
      () => initFlowTemplate('missing', { workspaceRoot: repo }),
      /pr-review, bugfix-tdd/u
    );
    for (const name of ['../escape', '', '-bad', 'a/b', 'a\\b', 'x'.repeat(49)]) {
      assert.throws(
        () => initFlowTemplate('pr-review', { workspaceRoot: repo, name }),
        /Invalid flow name/u
      );
    }
  });
});
