import { AGENT_SPECS } from '../agent-registry.mjs';
import { readAgySessionTelemetry } from '../agy-session-db.mjs';
import { excerpt } from '../observation.mjs';
import { isUnlimitedTimeout } from '../cli-args.mjs';
import {
  createAgyErrorCollector,
  describeAgyEffectiveModel,
  effortsForAgyModel,
  extractAgyEffortSuffix,
  formatAgyNativeResult,
  resolveAgyFollowupConfig,
  resolveAgyModel,
} from './agy-protocol.mjs';
import { createBaseStreamSession } from './stream-session.mjs';

export { createAgyErrorCollector, isAgyEffortFamily, resolveAgyModel } from './agy-protocol.mjs';

function parseAgyJsonStdout(stdout) {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  for (const line of trimmed.split('\n').reverse()) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') return obj.result || obj;
    } catch {}
  }
  return null;
}

function mapStepState(rawState) {
  if (rawState === 'ACTIVE') return 'running';
  if (rawState === 'DONE') return 'done';
  return 'unknown';
}

function projectAgyToolStep(step, key, state, tracker) {
  const info = step.tool_info || {};
  const isError = Boolean(info.error || step.error || /ERROR|FAIL/.test(step.state || ''));
  const toolName = step.tool_name || info.name || 'unknown';
  const touched =
    /write_file|edit_file/i.test(toolName) && typeof info.parameters?.Path === 'string'
      ? [info.parameters.Path]
      : [];
  tracker.upsertActivity({
    key,
    stepIndex: step.step_index,
    tool: toolName,
    status: isError ? 'error' : state,
    input: info.parameters,
    output: info.error || step.error || info.output,
    touchedFiles: touched,
  });
}

function projectAgyStepUpdate(step, conversationId, tracker) {
  if (!step || !Number.isInteger(step.step_index)) {
    tracker.warn('Unrecognized step retained in raw output.');
    return;
  }
  const key = `${conversationId || 'conv'}:${step.step_index}`;
  const state = mapStepState(step.state);
  if (step.step_type === 'tool') {
    projectAgyToolStep(step, key, state, tracker);
  } else if (step.step_type === 'thinking') {
    tracker.setLiveState('thinking');
  } else if (step.step_type === 'agent_response') {
    tracker.updateText({
      key,
      stepIndex: step.step_index,
      text: step.text_delta || '',
      delta: true,
      status: state,
    });
  }
}

export const agyDriver = {
  id: 'agy',
  capabilities: AGENT_SPECS.agy.capabilities,
  displayName: AGENT_SPECS.agy.displayName,
  installHint: AGENT_SPECS.agy.installHint,

  humanResumeCommand(conversationId) {
    return conversationId ? `agy --conversation ${conversationId}` : null;
  },

  readNativeTelemetry(job) {
    return job?.conversation_id ? readAgySessionTelemetry(job.conversation_id) : null;
  },

  resolveConfig({ kind = 'send', model, effort, config } = {}) {
    const resolvedModel = resolveAgyModel({ kind, model, effort, config });
    return {
      model: resolvedModel,
      effort: extractAgyEffortSuffix(resolvedModel),
    };
  },

  resolveFollowupConfig({ prior, model, effort, config } = {}) {
    return resolveAgyFollowupConfig({ prior, model, effort, config });
  },

  effortsForModel(modelId, config = null) {
    return effortsForAgyModel(modelId, config);
  },

  describeEffectiveModel({ kind = 'send', config, overrides, scope } = {}) {
    return describeAgyEffectiveModel({ kind, config, overrides, scope });
  },

  buildInvocation({
    kind = 'send',
    prompt,
    model,
    timeout,
    workspace,
    readonly = false,
    permissions = 'unrestricted',
    conversationId = null,
  }) {
    const format = kind === 'ask' ? 'json' : 'stream-json';
    // `agy` already defaults `--print-timeout` to `0s` (wait for the turn): never pass `none`.
    const timeoutFlags =
      timeout && !isUnlimitedTimeout(timeout) ? ['--print-timeout', timeout] : [];
    const args = [
      ...(model ? ['--model', model] : []),
      '--output-format',
      format,
      ...timeoutFlags,
      '--add-dir',
      workspace,
    ];
    if (conversationId) args.push('--conversation', conversationId);
    if (kind === 'ask' || readonly) args.push('--mode', 'plan');
    args.push(permissions !== 'restricted' ? '--dangerously-skip-permissions' : '--sandbox');
    return { args, stdinText: prompt, cwd: workspace };
  },

  parseForegroundOutput({ stdout, stderr, exitCode }) {
    const collector = createAgyErrorCollector();
    collector.write(stderr || '');
    collector.end();
    const parsed = parseAgyJsonStdout(stdout);
    const native = formatAgyNativeResult(parsed, collector.snapshot(), exitCode);
    if (!parsed || typeof parsed !== 'object') {
      throw Object.assign(
        new Error(`agy ask did not return parseable JSON (exit ${exitCode}): ${stderr || stdout}`),
        {
          native,
        }
      );
    }
    if (parsed.status === 'ERROR' || parsed.error) {
      throw Object.assign(new Error(parsed.error || `agy returned status ${parsed.status}`), {
        native,
      });
    }
    return {
      response: typeof parsed.response === 'string' ? parsed.response : '',
      conversationId: parsed.conversation_id || null,
      usage: parsed.stats || parsed.usage || null,
      native,
    };
  },

  createStreamSession({ onConversation = () => {} } = {}) {
    let resultPayload = null;
    let baseRef = null;
    const errorCollector = createAgyErrorCollector({
      onError(err) {
        if (err.retryable !== true) return;
        baseRef?.noteReconnect(err, `agy reported a retryable ${err.status || 'stream'} error`);
      },
    });

    return createBaseStreamSession({
      onConversation,
      // A native terminal error still ends the turn: `finalize` keeps it as streamFailure.
      isTurnCompleted: () => Boolean(resultPayload),
      onStderr(chunk, base) {
        baseRef = base;
        errorCollector.write(chunk);
      },
      onEvent(event, base) {
        baseRef = base;
        const body = event?.[event.event] || event;
        base.captureConversation(body?.conversation_id);
        if (event.event === 'init') return false;
        if (event.event === 'result' && event.result && typeof event.result === 'object') {
          resultPayload = event.result;
          base.tracker.setUsage(resultPayload.stats || resultPayload.usage);
          return true;
        }
        if (event.event !== 'step_update') {
          base.tracker.warn('Unknown event retained in raw output.');
          return false;
        }
        projectAgyStepUpdate(event.step_update, base.conversationId, base.tracker);
        return false;
      },
      onFinalize(exitCode, _meta, base) {
        baseRef = base;
        errorCollector.end();
        const native = formatAgyNativeResult(resultPayload, errorCollector.snapshot(), exitCode);
        if (resultPayload && (resultPayload.status === 'ERROR' || resultPayload.error)) {
          return {
            payload: null,
            streamFailure: resultPayload.error || `agy returned status ${resultPayload.status}`,
            native,
          };
        }
        if (base.transientErrorMessage && resultPayload) {
          native.recovered_stream_error = excerpt(base.transientErrorMessage, 512).text;
        }
        const payload = resultPayload
          ? {
              response: typeof resultPayload.response === 'string' ? resultPayload.response : '',
              conversation_id: resultPayload.conversation_id || base.conversationId,
              usage: resultPayload.stats || resultPayload.usage || null,
            }
          : null;
        return { payload, completed: Boolean(resultPayload), streamFailure: null, native };
      },
    });
  },
};
