// Slice 3A: a Codex command's exit code must survive `aggregated_output`. The event stream keeps
// its own file because tests/hosts/job-events-stream.test.mjs sits at the 600 effective line cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJobEventTimeline } from '../../src/job-events-stream.mjs';

function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-codex-exit-'));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeLines(file, events) {
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

function commandItem(id, exitCode, aggregatedOutput) {
  return {
    id,
    type: 'command_execution',
    command: `run ${id}`,
    exit_code: exitCode,
    aggregated_output: aggregatedOutput,
  };
}

test('codex command exit codes survive aggregated output and settle the row as an error', () => {
  withTempDir((tmp) => {
    const file = writeLines(path.join(tmp, 'codex-exit.events.jsonl'), [
      { type: 'item.started', item: { id: 'ok-out', type: 'command_execution', command: 'true' } },
      { type: 'item.completed', item: commandItem('ok-out', 0, 'no output here') },
      {
        type: 'item.started',
        item: { id: 'bad-out', type: 'command_execution', command: 'false' },
      },
      { type: 'item.completed', item: commandItem('bad-out', 3, 'lint failed') },
      { type: 'item.started', item: { id: 'bad-empty', type: 'command_execution', command: 'x' } },
      { type: 'item.completed', item: commandItem('bad-empty', 2, '') },
      { type: 'item.started', item: { id: 'ok-empty', type: 'command_execution', command: 'y' } },
      { type: 'item.completed', item: commandItem('ok-empty', 0, '') },
    ]);
    const res = readJobEventTimeline(file);
    const byId = new Map(res.items.filter((i) => i.kind === 'tool').map((item) => [item.id, item]));

    assert.equal(byId.get('ok-out').output_preview, 'no output here');
    assert.equal(byId.get('ok-out').status, 'done');
    // A non-zero exit must stay visible: the aggregated output alone would swallow it.
    assert.equal(byId.get('bad-out').output_preview, 'lint failed\n[exit 3]');
    assert.equal(byId.get('bad-out').status, 'error');
    assert.equal(byId.get('bad-empty').output_preview, 'exit 2');
    assert.equal(byId.get('bad-empty').status, 'error');
    assert.equal(byId.get('ok-empty').output_preview, 'exit 0');
    assert.equal(byId.get('ok-empty').status, 'done');
  });
});
