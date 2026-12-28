import { createActivityTracker, excerpt } from '../observation.mjs';
import { extractReconnectAttempt } from './reconnect-utils.mjs';

/**
 * Shared stream-session skeleton for target-harness drivers.
 * Owns tracker forwarding, deduplicated conversation capture, transient reconnect bookkeeping,
 * and optional bounded stderr capture so each driver only implements protocol projection.
 */
export function createBaseStreamSession({
  onConversation = () => {},
  isTurnCompleted,
  onEvent,
  onFinalize,
  onStderr = null,
  captureStderrBytes = 0,
}) {
  const tracker = createActivityTracker();
  const base = {
    tracker,
    conversationId: null,
    reconnectAttempt: 0,
    transientErrorMessage: null,
    stderr: '',
    captureConversation(candidate) {
      if (
        typeof candidate !== 'string' ||
        !candidate ||
        candidate.length > 256 ||
        candidate === base.conversationId
      ) {
        return false;
      }
      base.conversationId = candidate;
      onConversation(candidate);
      return true;
    },
    noteReconnect(event, message) {
      base.transientErrorMessage = message;
      base.reconnectAttempt = extractReconnectAttempt(event, base.reconnectAttempt);
      tracker.setReconnecting(base.reconnectAttempt, message);
    },
  };

  return {
    warn: tracker.warn,
    snapshot: tracker.snapshot,
    toolStartRevision: tracker.toolStartRevision,
    setStalled: tracker.setStalled,
    clearStalled: tracker.clearStalled,
    isTurnCompleted() {
      return Boolean(isTurnCompleted(base));
    },
    writeStderr(chunk) {
      if (onStderr) {
        onStderr(chunk, base);
        return;
      }
      if (captureStderrBytes > 0) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        base.stderr = excerpt(base.stderr + text, captureStderrBytes, true).text;
      }
    },
    acceptEvent(event) {
      tracker.touch();
      return Boolean(onEvent(event, base));
    },
    finalize(exitCode, meta = {}) {
      return onFinalize(exitCode, meta, base);
    },
  };
}
