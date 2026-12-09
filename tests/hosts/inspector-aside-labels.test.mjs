// Slice 3A: the aside's permission mode and touched-file porcelain helpers are pure, so they are
// pinned here without mounting a board.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT_DIR } from '../helpers/paths.mjs';
import { withFakeBoardEnv } from '../helpers/fake-dom.mjs';

function loadAsideHelpers() {
  const code = fs
    .readFileSync(path.join(ROOT_DIR, 'src', 'ui', 'parts', 'inspector-aside.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  const context = vm.createContext({});
  vm.runInContext(
    `${code}\n;globalThis.__aside = { permissionModeLabel, parseTouchedFile, touchedFileBadge };`,
    context
  );
  return context.__aside;
}

const { permissionModeLabel, parseTouchedFile, touchedFileBadge } = loadAsideHelpers();

const tr = {
  readOnly: '只读',
  permRestricted: '受限沙箱',
  permUnrestricted: '无限制（可写）',
  insFileAdd: '增',
  insFileMod: '改',
  insFileDel: '删',
  insFileRen: '移',
};

// The helpers come from a separate VM realm, so their objects are re-wrapped before deep equality.
const parsed = (raw, workspaceRoot) => ({ ...parseTouchedFile(raw, workspaceRoot) });
const badge = (raw) => {
  const found = touchedFileBadge(parsed(raw).code, tr);
  return found ? { ...found } : null;
};

test('permission modes read in the UI language instead of leaking the raw flag', () => {
  const label = (job) => permissionModeLabel(job, tr);
  assert.equal(label({ readonly: true }), tr.readOnly);
  assert.equal(label({ permissions: 'readonly' }), tr.readOnly);
  assert.equal(label({ permissions: 'read-only' }), tr.readOnly);
  assert.equal(label({ permissions: 'workspace-write' }), tr.permRestricted);
  assert.equal(label({ permissions: 'sandbox' }), tr.permRestricted);
  assert.equal(label({ permissions: 'default' }), tr.permRestricted);
  assert.equal(label({ permissions: 'restricted' }), tr.permRestricted);
  assert.equal(label({ permissions: 'unrestricted' }), tr.permUnrestricted);
  assert.equal(label({ permissions: 'full' }), tr.permUnrestricted);
  assert.equal(label({}), tr.permUnrestricted, 'an unset mode is not read-only');
  assert.equal(label({ permissions: 'custom-mode' }), 'custom-mode', 'unknown values pass through');
});

test('porcelain prefixes become a badge plus a clean path', () => {
  assert.deepEqual(parsed('M src/a.mjs'), { code: 'M', path: 'src/a.mjs' });
  assert.deepEqual(parsed('?? src/new.mjs'), { code: '??', path: 'src/new.mjs' });
  assert.deepEqual(parsed('AM src/both.mjs'), { code: 'AM', path: 'src/both.mjs' });
  assert.deepEqual(parsed('R old/a.mjs -> new/a.mjs'), { code: 'R', path: 'new/a.mjs' });
  assert.deepEqual(parsed('src/plain.mjs'), { code: '', path: 'src/plain.mjs' });
  assert.deepEqual(parsed(''), { code: '', path: '' });

  assert.deepEqual(badge('?? src/new.mjs'), { text: tr.insFileAdd, tone: 'is-add' });
  assert.deepEqual(badge('A src/new.mjs'), { text: tr.insFileAdd, tone: 'is-add' });
  assert.deepEqual(badge('M src/a.mjs'), { text: tr.insFileMod, tone: 'is-mod' });
  assert.deepEqual(badge('MM src/a.mjs'), { text: tr.insFileMod, tone: 'is-mod' });
  assert.deepEqual(badge('AM src/a.mjs'), { text: tr.insFileMod, tone: 'is-mod' });
  assert.deepEqual(badge('D src/gone.mjs'), { text: tr.insFileDel, tone: 'is-del' });
  assert.deepEqual(badge('R old -> new'), { text: tr.insFileRen, tone: 'is-ren' });
  assert.equal(badge('src/plain.mjs'), null, 'a prefix-less path shows no badge');
});

test('a workspace-absolute touched file folds to a workspace-relative path', () => {
  const winRoot = 'D:\\CodeApp\\workSpace\\braid';
  assert.deepEqual(parsed('M D:\\CodeApp\\workSpace\\braid\\src\\context-window.mjs', winRoot), {
    code: 'M',
    path: 'src/context-window.mjs',
  });
  assert.deepEqual(parsed('?? d:\\codeapp\\workspace\\BRAID\\tests\\a.test.mjs', winRoot), {
    code: '??',
    path: 'tests/a.test.mjs',
  });
  assert.deepEqual(
    parsed('R D:\\CodeApp\\workSpace\\braid\\old -> D:\\CodeApp\\workSpace\\braid\\new', winRoot),
    {
      code: 'R',
      path: 'new',
    }
  );
  // Only a complete directory boundary is trimmed: a sibling `braid-2` is a different workspace.
  assert.deepEqual(parsed('M D:\\CodeApp\\workSpace\\braid-2\\src\\a.mjs', winRoot), {
    code: 'M',
    path: 'D:/CodeApp/workSpace/braid-2/src/a.mjs',
  });
  assert.deepEqual(parsed('M /home/dev/braid/src/a.mjs', '/home/dev/braid'), {
    code: 'M',
    path: 'src/a.mjs',
  });
  assert.deepEqual(parsed('src/plain.mjs', '/home/dev/braid'), {
    code: '',
    path: 'src/plain.mjs',
  });
  assert.deepEqual(parsed('M src/a.mjs', ''), { code: 'M', path: 'src/a.mjs' });
  // An empty root must not treat the leading slash of a POSIX path as a root boundary.
  assert.deepEqual(parsed('M /home/dev/braid/src/a.mjs', ''), {
    code: 'M',
    path: '/home/dev/braid/src/a.mjs',
  });
});

test('a long code block folds to a preview and toggles both ways', async () => {
  await withFakeBoardEnv(async ({ BraidBoard }) => {
    const code = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n');
    const rendered = BraidBoard.renderFormattedMarkdown(`\`\`\`js\n${code}\n\`\`\``, {
      copyLabel: 'Copy',
      copiedLabel: 'Copied',
    });
    const pre = rendered.querySelector('.braid-md-pre');
    const toggle = rendered.querySelector('.braid-md-code-more');
    assert.ok(pre && toggle, 'a 30-line block mounts the fold toggle');
    assert.equal(pre.classList.contains('is-folded'), true, 'a long block starts folded');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');

    toggle.click();
    assert.equal(pre.classList.contains('is-folded'), false, 'the first click expands');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');

    toggle.click();
    assert.equal(pre.classList.contains('is-folded'), true, 'the second click folds again');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');

    const short = BraidBoard.renderFormattedMarkdown('```js\nconst a = 1;\n```');
    assert.equal(short.querySelector('.braid-md-code-more'), null, 'a short block never folds');
  });
});
