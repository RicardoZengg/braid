import { createActivityTracker, excerpt } from '../observation.mjs';
import { DRIVER_CAPABILITIES } from '../driver-capabilities.mjs';
import { BUILTIN_CONFIG, loadEffectiveConfig } from '../targets.mjs';
import { extractReconnectAttempt, isTransientReconnectEvent } from './reconnect-utils.mjs';

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const FILE_MUTATION_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
// `sonnet[1m]` selects Anthropic's 1M-token context window; it must reach `--model` verbatim.
const CONTEXT_SUFFIX_RE = /^(.+?)(\[\d+[mk]\])$/iu;

function normalizeClaudeEffort(effort, fallback) {
  if (!effort) return fallback;
  const e = String(effort).toLowerCase();
  if (e === 'inherit') return null;
  if (VALID_EFFORTS.has(e)) return e;
  throw new Error(`invalid --effort "${effort}" for claude (expected low|medium|high|xhigh|max)`);
}

function pickClaudeBaseDefaults(defaults, kind) {
  const sendModel = defaults.model || defaults.sendModel || 'sonnet';
  if (kind === 'ask') {
    return {
      defaultModel: defaults.askModel || sendModel,
      defaultEffort: defaults.askEffort || 'low',
    };
  }
  return {
    defaultModel: sendModel,
    defaultEffort: defaults.effort || defaults.sendEffort || 'high',
  };
}

function splitContextSuffix(rawModel) {
  const match = CONTEXT_SUFFIX_RE.exec(rawModel);
  if (!match) return { base: rawModel, suffix: '' };
  return { base: match[1], suffix: match[2] };
}

export function resolveClaudeModelAndEffort({ kind = 'send', model, effort, config } = {}) {
  const effective = config || loadEffectiveConfig().config;
  const defaults = { ...BUILTIN_CONFIG.defaults.claude, ...(effective?.defaults?.claude || {}) };
  const mappings = { ...BUILTIN_CONFIG.mappings.claude, ...(effective?.mappings?.claude || {}) };

  const { defaultModel, defaultEffort } = pickClaudeBaseDefaults(defaults, kind);
  const rawModel = model || defaultModel;
  const { base, suffix } = splitContextSuffix(String(rawModel));
  // The mapping applies to the bare name; the context suffix rides along untouched.
  const resolvedModel =
    base === 'inherit' ? null : (Object.hasOwn(mappings, base) ? mappings[base] : base) + suffix;
  const resolvedEffort = normalizeClaudeEffort(
    effort,
    defaultEffort === 'inherit' ? null : defaultEffort
  );
  return { model: resolvedModel, effort: resolvedEffort };
}

function buildClaudePermissionFlags({ readonly, permissions }) {
  if (permissions !== 'restricted') {
    return readonly
      ? ['--dangerously-skip-permissions', '--disallowed-tools', 'Edit,Write,NotebookEdit']
      : ['--dangerously-skip-permissions'];
  }
  return readonly
    ? ['--restricted', '--permission-mode', 'plan', '--permission-prompts', 'none']
    : ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'];
}

function extractTouchedFilesFromToolUse(toolName, input) {
  if (
    !FILE_MUTATION_TOOLS.has(String(toolName || '').toLowerCase()) ||
    !input ||
    typeof input !== 'object'
  ) {
    return [];
  }
  const candidate = input.file_path || input.notebook_path || input.path;
  return typeof candidate === 'string' && candidate ? [candidate] : [];
}

function joinClaudeErrorsArray(errors) {
  if (!Array.isArray(errors) || !errors.length) return '';
  return errors
    .map((e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e)))
    .filter(Boolean)
    .join('; ');
}

function extractClaudeErrorMessage(obj, fallback = 'Claude Code execution failed.') {
  if (!obj || typeof obj !== 'object') return fallback;
  const candidates = [
    typeof obj.result === 'string' ? obj.result.trim() : '',
    joinClaudeErrorsArray(obj.errors),
    typeof obj.error === 'string' ? obj.error : '',
    typeof obj.error?.message === 'string' ? obj.error.message : '',
    typeof obj.message === 'string' ? obj.message : '',
  ];
  return candidates.find(Boolean) || fallback;
}

function isClaudeErrorResult(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.is_error === true || Boolean(obj.error)) return true;
  return typeof obj.subtype === 'string' && obj.subtype.startsWith('error');
}

function parseClaudeJsonStdout(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return [...parsed].reverse().find((item) => item?.type === 'result') || parsed.at(-1) || null;
    }
    return parsed;
  } catch {}
  for (const line of trimmed.split('\n').reverse()) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') return obj;
    } catch {}
  }
  return null;
}

function projectAssistantBlocks(blocks, ctx) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking') {
      ctx.tracker.setLiveState('thinking');
    } else if (block.type === 'text' && typeof block.text === 'string') {
      ctx.setLastText(block.text);
      ctx.tracker.updateText({
        key: `${ctx.getSessionId() || 'claude'}:text`,
        text: block.text,
        delta: false,
      });
    } else if (block.type === 'tool_use') {
      const id = block.id || `tool_${Date.now()}`;
      const name = block.name || 'tool';
      ctx.toolNames.set(id, name);
      if (block.input !== undefined) ctx.toolInputs.set(id, block.input);
      ctx.tracker.upsertActivity({
        key: id,
        tool: name,
        status: 'running',
        input: block.input,
        touchedFiles: extractTouchedFilesFromToolUse(name, block.input),
      });
    }
  }
}

function projectUserToolResults(blocks, ctx) {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    if (block?.type !== 'tool_result') continue;
    const id = block.tool_use_id || 'tool_result';
    const tool = ctx.toolNames.get(id) || 'tool';
    // A `tool_result` rarely repeats its input: reuse the `tool_use` input so the loop detector
    // can tell two different files apart, then drop it.
    const input = ctx.toolInputs.get(id);
    ctx.toolInputs.delete(id);
    ctx.tracker.upsertActivity({
      key: id,
      tool,
      status: block.is_error ? 'error' : 'done',
      ...(input !== undefined ? { input } : {}),
      output: block.content,
    });
  }
}

function formatClaudeNative(resultEvent, exitCode, streamError, recoveredError = null) {
  return {
    target: 'claude',
    exit_code: exitCode,
    ...(typeof resultEvent?.subtype === 'string'
      ? { subtype: excerpt(resultEvent.subtype, 128).text }
      : {}),
    ...(typeof resultEvent?.total_cost_usd === 'number'
      ? { total_cost_usd: resultEvent.total_cost_usd }
      : {}),
    ...(streamError ? { stream_error: excerpt(streamError, 512).text } : {}),
    ...(recoveredError ? { recovered_stream_error: excerpt(recoveredError, 512).text } : {}),
  };
}

function claudeNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

// The last assistant message's usage is the current context window; `result.usage` is the
// cumulative turn total and must not drive the live context watermark.
function claudeContextUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    input_tokens: claudeNumber(usage.input_tokens) ?? 0,
    cache_read_input_tokens: claudeNumber(usage.cache_read_input_tokens) ?? 0,
    cache_creation_input_tokens: claudeNumber(usage.cache_creation_input_tokens) ?? 0,
    output_tokens: claudeNumber(usage.output_tokens) ?? 0,
  };
}

function claudeModelContextWindow(resultEvent) {
  const modelUsage = resultEvent?.modelUsage;
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Array.isArray(modelUsage) ? modelUsage : Object.values(modelUsage);
  for (const entry of entries) {
    const limit = claudeNumber(entry?.contextWindow, entry?.context_window);
    if (limit && limit > 0) return limit;
  }
  return null;
}

function claudePayloadUsage(resultEvent, latestContextUsage, contextWindowLimit) {
  const resultUsage = resultEvent?.usage;
  if (!resultUsage || typeof resultUsage !== 'object') return null;
  return {
    ...resultUsage,
    ...(latestContextUsage ? { context_usage: latestContextUsage } : {}),
    ...(contextWindowLimit ? { context_window_limit: contextWindowLimit } : {}),
  };
}

function claudeRecoveredError({
  resultEvent,
  exitCode,
  streamError,
  transientErrorMessage,
  teardownOnly = false,
}) {
  if (streamError || !transientErrorMessage || !resultEvent) return null;
  if (exitCode !== 0 && !teardownOnly) return null;
  return isClaudeErrorResult(resultEvent) ? null : transientErrorMessage;
}

function finalizeClaudeStream({
  resultEvent,
  exitCode,
  streamError,
  transientErrorMessage,
  lastAssistantText,
  sessionId,
  latestContextUsage = null,
  contextWindowLimit = null,
  meta = {},
}) {
  // A retryable mid-stream error only recovers when a clean result actually completes the turn —
  // or when Braid's own teardown killed a turn that already delivered that result.
  const teardownOnly = meta.reason === 'hard_timeout' || meta.reason === 'post_completion_grace';
  const recovered = claudeRecoveredError({
    resultEvent,
    exitCode,
    streamError,
    transientErrorMessage,
    teardownOnly,
  });
  const native = formatClaudeNative(resultEvent, exitCode, streamError, recovered);
  if (streamError) return { payload: null, streamFailure: streamError, native };
  if (transientErrorMessage && !resultEvent && exitCode !== 0) {
    return { payload: null, streamFailure: transientErrorMessage, native };
  }
  const responseText =
    typeof resultEvent?.result === 'string' ? resultEvent.result : lastAssistantText;
  // Mid-turn narration from a crashed run is not a reply: drop it unless the turn completed.
  if (!resultEvent && (exitCode !== 0 || Boolean(meta.killedSignal))) {
    return { payload: null, completed: false, streamFailure: null, native };
  }
  if (resultEvent || (typeof responseText === 'string' && responseText.length > 0)) {
    return {
      payload: {
        response: responseText ?? '',
        conversation_id: resultEvent?.session_id || sessionId,
        usage: claudePayloadUsage(resultEvent, latestContextUsage, contextWindowLimit),
      },
      completed: Boolean(resultEvent),
      streamFailure: null,
      native,
    };
  }
  return { payload: null, completed: false, streamFailure: null, native };
}

export const claudeDriver = {
  id: 'claude',
  capabilities: DRIVER_CAPABILITIES.claude,
  displayName: 'Anthropic Claude Code CLI',
  installHint:
    'Claude Code CLI was not found. Install `@anthropic-ai/claude-code` or `brew install claude`' +
    ' and verify with `claude --version`.',

  humanResumeCommand(conversationId) {
    return conversationId ? `claude --resume ${conversationId}` : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    return resolveClaudeModelAndEffort({ kind, model, effort, config });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model,
    effort = 'high',
    workspace,
    readonly = false,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const effectiveReadonly = kind === 'ask' || Boolean(readonly);
    const formatFlags =
      kind === 'ask'
        ? ['--output-format', 'json', '--no-session-persistence']
        : ['--output-format', 'stream-json', '--verbose'];
    const resumeFlags = kind !== 'ask' && conversationId ? ['--resume', conversationId] : [];
    const permFlags = buildClaudePermissionFlags({ readonly: effectiveReadonly, permissions });
    const modelFlags = [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];

    const args = [
      '-p',
      ...formatFlags,
      '--add-dir',
      workspace,
      ...resumeFlags,
      ...permFlags,
      ...modelFlags,
    ];
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const parsed = parseClaudeJsonStdout(stdout);
    if (!parsed || typeof parsed !== 'object') {
      const detail = (stderr || stdout || '').trim();
      throw Object.assign(
        new Error(`claude ask did not return parseable JSON (exit ${exitCode}): ${detail}`),
        {
          native: formatClaudeNative(null, exitCode, null),
        }
      );
    }
    if (isClaudeErrorResult(parsed)) {
      const msg = extractClaudeErrorMessage(parsed);
      throw Object.assign(new Error(msg), { native: formatClaudeNative(parsed, exitCode, msg) });
    }
    return {
      response: typeof parsed.result === 'string' ? parsed.result : '',
      conversationId: parsed.session_id || null,
      usage: parsed.usage || null,
      native: formatClaudeNative(parsed, exitCode, null),
    };
  },

  createStreamSession({ onConversation = () => {} } = {}) {
    const tracker = createActivityTracker();
    const toolNames = new Map();
    const toolInputs = new Map();
    let sessionId = null;
    let lastAssistantText = null;
    let resultEvent = null;
    let latestContextUsage = null;
    let contextWindowLimit = null;
    let streamError = null;
    let transientErrorMessage = null;
    let reconnectAttempt = 0;

    const captureSession = (candidate) => {
      if (
        typeof candidate === 'string' &&
        candidate &&
        candidate.length <= 256 &&
        candidate !== sessionId
      ) {
        sessionId = candidate;
        onConversation(candidate);
      }
    };

    const projCtx = {
      tracker,
      toolNames,
      toolInputs,
      getSessionId: () => sessionId,
      setLastText: (txt) => {
        lastAssistantText = txt;
      },
    };

    return {
      warn: tracker.warn,
      snapshot: tracker.snapshot,
      setStalled: tracker.setStalled,
      clearStalled: tracker.clearStalled,
      isTurnCompleted() {
        // The turn is over (a `result` event, error or not): teardown may now be bounded.
        return Boolean(resultEvent) || Boolean(streamError);
      },
      writeStderr() {},
      acceptEvent(event) {
        tracker.touch();
        const liveUsage = event?.message?.usage || event?.usage;
        tracker.setUsage(liveUsage);
        captureSession(event?.session_id);
        const type = event?.type;
        if (type === 'assistant') {
          latestContextUsage = claudeContextUsage(event.message?.usage) || latestContextUsage;
          projectAssistantBlocks(event.message?.content, projCtx);
          return false;
        }
        if (type === 'user') {
          projectUserToolResults(event.message?.content, projCtx);
          return false;
        }
        if (type === 'result') {
          resultEvent = event;
          contextWindowLimit = claudeModelContextWindow(event);
          if (isClaudeErrorResult(event)) {
            streamError = extractClaudeErrorMessage(event);
          } else if (typeof event.result === 'string') {
            lastAssistantText = event.result;
            tracker.updateText({
              key: `${sessionId || 'claude'}:final`,
              text: event.result,
              status: 'done',
            });
          }
          return true;
        }
        if (type === 'error' || isTransientReconnectEvent(event)) {
          const message = extractClaudeErrorMessage(event, 'Claude stream error.');
          if (isTransientReconnectEvent(event)) {
            // Retryable: the harness is reconnecting, not failing. Only a missing result fails.
            transientErrorMessage = message;
            reconnectAttempt = extractReconnectAttempt(event, reconnectAttempt);
            tracker.setReconnecting(reconnectAttempt, message);
            return false;
          }
          streamError = message;
        }
        return false;
      },
      finalize(exitCode, meta = {}) {
        return finalizeClaudeStream({
          resultEvent,
          exitCode,
          streamError,
          transientErrorMessage,
          lastAssistantText,
          sessionId,
          latestContextUsage,
          contextWindowLimit,
          meta,
        });
      },
    };
  },
};
