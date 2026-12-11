import { createActivityTracker, createParser, excerpt } from '../observation.mjs';
import { DRIVER_CAPABILITIES } from '../driver-capabilities.mjs';
import { resolveDshModelAndEffort, writeDshModelPatchFile } from './dsh-protocol.mjs';
import { extractReconnectAttempt, isTransientReconnectEvent } from './reconnect-utils.mjs';

export { resolveDshModelAndEffort, writeDshModelPatchFile } from './dsh-protocol.mjs';

function extractDshTouchedFiles(toolName, input) {
  if (!/write|edit|patch/i.test(String(toolName || '')) || !input || typeof input !== 'object')
    return [];
  const candidate = input.path || input.file_path || input.filePath;
  return typeof candidate === 'string' && candidate ? [candidate] : [];
}

function resolveDshEventToolId(event) {
  return event.id || event.callId || event.toolCallId || 'dsh_tool';
}

function resolveDshEventToolName(event, fallback) {
  return event.name || event.tool || event.toolName || fallback;
}

function projectDshToolCall(event, ctx) {
  const id = resolveDshEventToolId(event);
  const name = resolveDshEventToolName(event, 'tool');
  const input = event.input ?? event.args ?? event.arguments;
  ctx.toolNames.set(id, name);
  if (input !== undefined) ctx.toolInputs.set(id, input);
  ctx.tracker.upsertActivity({
    key: id,
    tool: name,
    status: 'running',
    input,
    touchedFiles: extractDshTouchedFiles(name, input),
  });
}

function projectDshToolResult(event, ctx) {
  const id = resolveDshEventToolId(event);
  const name = resolveDshEventToolName(event, ctx.toolNames.get(id) || 'tool');
  const isErr = Boolean(event.isError || event.is_error || event.error);
  // A `tool_result` rarely repeats its input: reuse the call's input so the loop detector can
  // tell two different files apart, then drop it.
  const input = ctx.toolInputs.get(id);
  ctx.toolInputs.delete(id);
  ctx.tracker.upsertActivity({
    key: id,
    tool: name,
    status: isErr ? 'error' : 'done',
    ...(input !== undefined ? { input } : {}),
    output: event.error ?? event.output ?? event.result ?? event.content,
  });
}

const TERMINAL_DSH_TYPES = new Set(['final', 'result', 'done', 'turn/end']);
const TEXT_DSH_TYPES = new Set(['text', 'message', 'assistant_message', 'assistant/message']);
const TOOL_CALL_DSH_TYPES = new Set(['tool_call', 'tool/call']);
const TOOL_RESULT_DSH_TYPES = new Set(['tool_result', 'tool/result']);

function extractDshTextPayload(event) {
  for (const key of ['text', 'result', 'response', 'answer', 'output', 'content']) {
    if (typeof event?.[key] === 'string') return event[key];
  }
  return null;
}

function cleanDshStderr(stderr) {
  return String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l && !l.startsWith('dsh: reasoning:'))
    .join('\n');
}

/**
 * A retryable stream error only recovers when the turn actually completed cleanly — or when Braid's
 * own teardown (grace / hard timeout) killed an already-finished turn.
 */
function dshRecoveredStreamError({
  exitCode,
  streamError,
  transientErrorMessage,
  turnCompleted,
  meta = {},
}) {
  if (streamError || !transientErrorMessage || !turnCompleted) return false;
  if (meta.reason === 'hard_timeout' || meta.reason === 'post_completion_grace') return true;
  return exitCode === 0;
}

function finalizeDshStreamState({
  exitCode,
  streamError,
  transientErrorMessage,
  finalResponse,
  accumulatedText,
  turnCompleted,
  sessionId,
  usage,
  meta = {},
}) {
  const recovered = dshRecoveredStreamError({
    exitCode,
    streamError,
    transientErrorMessage,
    turnCompleted,
    meta,
  });
  const fatalStreamError = streamError || (recovered ? null : transientErrorMessage) || null;
  const native = {
    target: 'dsh',
    exit_code: exitCode,
    ...(fatalStreamError ? { stream_error: excerpt(fatalStreamError, 512).text } : {}),
    ...(recovered ? { recovered_stream_error: excerpt(transientErrorMessage, 512).text } : {}),
  };
  if (fatalStreamError) return { payload: null, streamFailure: fatalStreamError, native };
  // Mid-turn narration from a crashed run is not a reply: drop it unless the turn completed.
  if (!turnCompleted && (exitCode !== 0 || Boolean(meta.killedSignal))) {
    return { payload: null, completed: false, streamFailure: null, native };
  }
  const resolvedText = finalResponse ?? (accumulatedText.length > 0 ? accumulatedText : null);
  if (turnCompleted || resolvedText !== null) {
    return {
      payload: { response: resolvedText ?? '', conversation_id: sessionId, usage },
      completed: Boolean(turnCompleted),
      streamFailure: null,
      native,
    };
  }
  return { payload: null, completed: false, streamFailure: null, native };
}

function pickDshErrorText(candidates, fallback = 'DeepSeek Harness turn ended with error.') {
  for (const raw of candidates) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text) return text;
  }
  return fallback;
}

function dshFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

// `status.step_end.usage` is per-step: input is uncached, cacheRead is the prefix, total = sum.
function readDshStepUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = dshFinite(usage.inputTokens, usage.input_tokens);
  const cached = dshFinite(usage.cacheReadTokens, usage.cached_tokens, usage.cached_input_tokens);
  const output = dshFinite(usage.outputTokens, usage.output_tokens);
  const total = dshFinite(usage.totalTokens, usage.total_tokens);
  if (input === undefined && cached === undefined && output === undefined && total === undefined) {
    return null;
  }
  const resolvedInput = input || 0;
  const resolvedCached = cached || 0;
  const resolvedOutput = output || 0;
  return {
    input_tokens: resolvedInput,
    cached_tokens: resolvedCached,
    output_tokens: resolvedOutput,
    total_tokens: total ?? resolvedInput + resolvedCached + resolvedOutput,
  };
}

function addDshStepUsage(cumulative, step) {
  const prior = cumulative || {
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  return {
    input_tokens: prior.input_tokens + step.input_tokens,
    cached_tokens: prior.cached_tokens + step.cached_tokens,
    output_tokens: prior.output_tokens + step.output_tokens,
    total_tokens: prior.total_tokens + step.total_tokens,
    steps: (prior.steps || 0) + 1,
  };
}

function trackDshStepUsage(state, usage) {
  const step = readDshStepUsage(usage);
  if (!step) return false;
  state.cumulativeUsage = addDshStepUsage(state.cumulativeUsage, step);
  state.latestContextUsage = {
    input_tokens: step.input_tokens,
    cached_tokens: step.cached_tokens,
    output_tokens: step.output_tokens,
  };
  state.stepUsages += 1;
  // Live `observe` must watermark the latest window, never the cumulative session total.
  state.tracker.setUsage(state.latestContextUsage);
  return true;
}

function extractDshTerminalError(event, priorError = null) {
  const fallback = priorError || 'DeepSeek Harness turn ended with error.';
  if (event?.reason?.kind === 'error') {
    return pickDshErrorText(
      [
        event.reason.error,
        event.reason.error?.message,
        event.reason.message,
        event.message,
        event.text,
      ],
      fallback
    );
  }
  const explicitError = pickDshErrorText([event?.error, event?.error?.message], null);
  if (explicitError) return explicitError;
  if (event?.isError === true || event?.is_error === true) {
    return pickDshErrorText([event.message, event.text], fallback);
  }
  return null;
}

function applyDshTerminalEvent(event, state) {
  const terminalError = extractDshTerminalError(event, state.streamError);
  if (terminalError) {
    state.streamError = terminalError;
    return;
  }
  state.turnCompleted = true;
  state.usage = event.usage || state.usage;
  const text = extractDshTextPayload(event);
  if (text !== null) state.finalResponse = text;
  state.tracker.updateText({
    key: `${state.sessionId || 'dsh'}:final`,
    text: state.finalResponse ?? state.accumulatedText,
    status: 'done',
  });
}

export const dshDriver = {
  id: 'dsh',
  capabilities: DRIVER_CAPABILITIES.dsh,
  displayName: 'DeepSeek Harness CLI',
  installHint:
    'DeepSeek Harness CLI (`dsh`) was not found. ' +
    'Install DeepSeek Harness and verify with `dsh --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `dsh tui --resume ${conversationId}` : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolveDshModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model = null,
    effort = null,
    workspace,
    readonly = false,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const effectiveReadonly = kind === 'ask' || Boolean(readonly);
    const permPreset =
      permissions !== 'restricted'
        ? 'danger-full-access'
        : effectiveReadonly
          ? 'read-only'
          : 'workspace-write';
    const patchFile = writeDshModelPatchFile({ workspace, model, effort, conversationId });

    const args = [
      '--profile',
      'headless',
      ...(patchFile ? ['--patch', patchFile] : []),
      '--json',
      ...(kind !== 'ask' && conversationId ? ['--session-id', conversationId] : []),
      '--permission-mode',
      permPreset,
      '--approval-policy',
      'never',
      '-',
    ];
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const cleanedStderr = cleanDshStderr(stderr);
    const session = dshDriver.createStreamSession();
    const parser = createParser((ev) => session.acceptEvent(ev), session.warn);
    parser.write(Buffer.from(stdout || '', 'utf8'));
    parser.end();
    session.writeStderr(cleanedStderr);
    const finalized = session.finalize(exitCode);
    if (finalized.streamFailure) {
      throw Object.assign(new Error(finalized.streamFailure), { native: finalized.native });
    }
    if (!finalized.payload) {
      throw Object.assign(
        new Error(
          `dsh ask did not return a completed turn (exit ${exitCode}): ${cleanedStderr || stdout}`
        ),
        { native: finalized.native }
      );
    }
    return {
      response: finalized.payload.response,
      conversationId: finalized.payload.conversation_id,
      usage: finalized.payload.usage,
      native: finalized.native,
    };
  },

  createStreamSession({ onConversation = () => {} } = {}) {
    const tracker = createActivityTracker();
    const toolNames = new Map();
    const toolInputs = new Map();
    const state = {
      tracker,
      sessionId: null,
      accumulatedText: '',
      finalResponse: null,
      turnCompleted: false,
      usage: null,
      cumulativeUsage: null,
      latestContextUsage: null,
      stepUsages: 0,
      streamError: null,
      transientErrorMessage: null,
      reconnectAttempt: 0,
      thinkingPhaseSet: false,
    };

    const captureSession = (ev) => {
      const candidate = ev?.sessionId || ev?.session_id || ev?.session?.id;
      if (
        typeof candidate === 'string' &&
        candidate &&
        candidate.length <= 256 &&
        candidate !== state.sessionId
      ) {
        state.sessionId = candidate;
        onConversation(candidate);
      }
    };

    const applyTextEvent = (event) => {
      const key = `${state.sessionId || 'dsh'}:text`;
      if (typeof event.delta === 'string') {
        state.accumulatedText += event.delta;
        tracker.updateText({ key, text: event.delta, delta: true });
        return;
      }
      const full = extractDshTextPayload(event);
      if (full !== null) {
        state.accumulatedText = full;
        tracker.updateText({ key, text: full, delta: false });
      }
    };

    return {
      warn: tracker.warn,
      snapshot: tracker.snapshot,
      setStalled: tracker.setStalled,
      clearStalled: tracker.clearStalled,
      isTurnCompleted() {
        // The turn is over (clean `final` or a terminal error): teardown may now be bounded.
        return state.turnCompleted || Boolean(state.streamError);
      },
      writeStderr() {},
      acceptEvent(event) {
        tracker.touch();
        const type = event?.type;
        const stepTracked =
          type === 'status' && event.phase === 'step_end'
            ? trackDshStepUsage(state, event.usage)
            : false;
        if (!stepTracked && event?.usage) tracker.setUsage(event.usage);
        captureSession(event);
        if (type === 'error') {
          const message = pickDshErrorText(
            [event.message, event.error, event.error?.message],
            'DeepSeek Harness stream error.'
          );
          if (isTransientReconnectEvent(event)) {
            state.transientErrorMessage = message;
            state.reconnectAttempt = extractReconnectAttempt(event, state.reconnectAttempt);
            tracker.setReconnecting(state.reconnectAttempt, message);
            return false;
          }
          state.streamError = message;
          return true;
        }
        if (type === 'thinking') {
          // Keep last_event_at fresh during long reasoning turns without touching the
          // <= 8 KiB progress.json budget (thinking text lives in events.jsonl).
          if (!state.thinkingPhaseSet) {
            state.thinkingPhaseSet = true;
            tracker.setPhase('thinking');
          }
          return false;
        }
        if (TERMINAL_DSH_TYPES.has(type)) {
          applyDshTerminalEvent(event, state);
          return true;
        }
        if (isTransientReconnectEvent(event)) {
          // `status`/`system` retry notices arrive before `final`: reconnecting, not failing.
          state.transientErrorMessage = event.message || 'DeepSeek Harness stream retry.';
          state.reconnectAttempt = extractReconnectAttempt(event, state.reconnectAttempt);
          tracker.setReconnecting(state.reconnectAttempt, state.transientErrorMessage);
          return false;
        }
        if (TEXT_DSH_TYPES.has(type)) {
          applyTextEvent(event);
          return false;
        }
        if (TOOL_CALL_DSH_TYPES.has(type))
          projectDshToolCall(event, { tracker, toolNames, toolInputs });
        else if (TOOL_RESULT_DSH_TYPES.has(type))
          projectDshToolResult(event, { tracker, toolNames, toolInputs });
        return false;
      },
      finalize(exitCode, meta = {}) {
        const usage =
          state.stepUsages > 0
            ? { ...state.cumulativeUsage, context_usage: state.latestContextUsage }
            : state.usage;
        return finalizeDshStreamState({ exitCode, ...state, usage, meta });
      },
    };
  },
};
