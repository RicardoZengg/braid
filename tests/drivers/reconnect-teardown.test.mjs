import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeDriver } from '../../src/drivers/claude.mjs';
import { codexDriver } from '../../src/drivers/codex.mjs';
import { dshDriver } from '../../src/drivers/dsh.mjs';

test('a teardown kill after a delivered answer still recovers the transient retry', () => {
  // Braid's own grace/hard-timeout teardown kills the process tree, so Windows reports exit 1 for a
  // turn that already delivered its answer: only a *teardown* may recover the retry notice.
  const delivered = {
    codex: () => {
      const session = codexDriver.createStreamSession();
      session.acceptEvent({ type: 'error', message: 'Reconnecting... 5/5 (EOF 502)' });
      session.acceptEvent({
        type: 'item.completed',
        item: { id: 'm1', type: 'agent_message', text: 'Delivered.' },
      });
      session.acceptEvent({ type: 'turn.completed' });
      return session;
    },
    claude: () => {
      const session = claudeDriver.createStreamSession();
      session.acceptEvent({
        type: 'system',
        subtype: 'retry',
        message: 'stream disconnected, retrying (attempt 2)',
      });
      session.acceptEvent({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'c1',
        result: 'Delivered.',
      });
      return session;
    },
    dsh: () => {
      const session = dshDriver.createStreamSession();
      session.acceptEvent({
        type: 'status',
        status: 'reconnecting',
        message: 'retrying stream (attempt 3)',
      });
      session.acceptEvent({ type: 'final', sessionId: 'd1', text: 'Delivered.' });
      return session;
    },
  };

  for (const [name, make] of Object.entries(delivered)) {
    for (const reason of ['post_completion_grace', 'hard_timeout']) {
      const fin = make().finalize(1, { reason });
      assert.equal(fin.streamFailure, null, `${name}: ${reason} must not drop the answer`);
      assert.equal(fin.payload.response, 'Delivered.');
      assert.match(fin.native.recovered_stream_error, /retrying|Reconnecting/u);
    }
    const canceled = make().finalize(1, { reason: 'canceled' });
    assert.equal(
      canceled.native.recovered_stream_error,
      undefined,
      `${name}: a cancel is never laundered into a recovery`
    );
  }
});

test('a teardown reason never rescues a retry without a successful terminal state', () => {
  const retriedOnly = {
    codex: () => {
      const session = codexDriver.createStreamSession();
      session.acceptEvent({ type: 'error', message: 'Reconnecting... 5/5 (EOF 502)' });
      session.acceptEvent({
        type: 'item.completed',
        item: { id: 'm1', type: 'agent_message', text: 'Narration only.' },
      });
      return session;
    },
    claude: () => {
      const session = claudeDriver.createStreamSession();
      session.acceptEvent({
        type: 'system',
        subtype: 'retry',
        message: 'stream disconnected, retrying (attempt 2)',
      });
      return session;
    },
    dsh: () => {
      const session = dshDriver.createStreamSession();
      session.acceptEvent({
        type: 'status',
        status: 'reconnecting',
        message: 'retrying stream (attempt 3)',
      });
      return session;
    },
  };

  for (const [name, make] of Object.entries(retriedOnly)) {
    const fin = make().finalize(1, { reason: 'post_completion_grace' });
    assert.equal(fin.payload, null, `${name}: an unfinished turn is not a delivery`);
    assert.match(fin.streamFailure, /retrying|Reconnecting/u, `${name}: the retry stays the error`);
  }
});
