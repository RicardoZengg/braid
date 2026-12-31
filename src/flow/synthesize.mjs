/* synthesize(): blind proposals in parallel, then one synthesizer turn.
   Extracted from primitives.mjs to keep that module under the 600-line gate. */
import { isAgentPreset } from './agent-preset.mjs';
import {
  ensureFlowContext,
  functionalAgent,
  publishFlowStage,
  requireNonEmptyPrompt,
  runAgentTurn,
  startFunctional,
} from './runtime.mjs';
import { createStageGroupId } from './trace.mjs';

const PROPOSAL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function validateSynthesizeInputs(prompt, opts) {
  requireNonEmptyPrompt(prompt, 'synthesize(prompt, options) prompt');
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('synthesize(prompt, options) expects an options object.');
  }
  const { agents, synthesizer } = opts;
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new Error('synthesize() requires a non-empty `agents` array of agent(...) presets.');
  }
  if (!agents.every(isAgentPreset)) {
    throw new Error('synthesize() `agents` only accepts agent(...) presets.');
  }
  if (!isAgentPreset(synthesizer)) {
    throw new Error('synthesize() requires a `synthesizer` agent(...) preset.');
  }
}

// Default fan-out is capped at 4 (spec §3.2 item 3); explicit values still clamp to agents.length.
const DEFAULT_MAX_CONCURRENCY = 4;

function resolveConcurrency(value, agentCount) {
  if (value === null || value === undefined) {
    return Math.min(DEFAULT_MAX_CONCURRENCY, agentCount);
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('synthesize() `maxConcurrency` must be a positive integer.');
  }
  return Math.min(value, agentCount);
}

async function runWithConcurrency(items, limit, execution, run) {
  const results = new Array(items.length);
  let cursor = 0;
  const slots = execution?.actions ?? Array.from({ length: limit });
  const workers = slots.map(async (first) => {
    let action = first;
    while (cursor < items.length && (!execution || (action && !execution.result))) {
      const index = cursor;
      cursor += 1;
      const { turn, next } = await run(items[index], index, action);
      results[index] = turn;
      action = next;
    }
  });
  await Promise.all(workers);
  return results;
}

function proposalBlock(proposal, idx) {
  const letter = PROPOSAL_ALPHABET[idx % PROPOSAL_ALPHABET.length];
  const label = idx >= PROPOSAL_ALPHABET.length ? `${letter}${idx}` : letter;
  return `### Proposal ${label}\n${proposal.text}`;
}

function buildSynthesisPrompt(prompt, proposals, missing = []) {
  const blocks = proposals.map(proposalBlock);
  const missingBlock = missing.length
    ? `\n\n## Missing Analysts\n\n` +
      `These branches failed and are absent from the proposals above; do not invent their ` +
      `findings.\n\n` +
      missing.map((m) => `- ${m.role}: ${m.error}`).join('\n')
    : '';
  return (
    `You are synthesizing ${proposals.length} independent blind analyses for the task below.\n` +
    `Align genuine consensus, surface concrete trade-offs or disagreements without papering ` +
    `over them, and produce a clear, actionable synthesis.\n\n` +
    `## Original Prompt\n${prompt.trim()}\n\n` +
    `## Blind Proposals\n\n${blocks.join('\n\n---\n\n')}${missingBlock}`
  );
}

export async function synthesize(prompt, opts = {}) {
  validateSynthesizeInputs(prompt, opts);
  const {
    agents,
    synthesizer,
    stage = 'synthesize',
    allowPartial = false,
    maxConcurrency = null,
  } = opts;
  const limit = resolveConcurrency(maxConcurrency, agents.length);
  const groupId = createStageGroupId(stage);
  const ctx = ensureFlowContext();
  publishFlowStage(ctx, { phase: stage, stepLabel: `${stage}:analyze`, status: 'running' });

  const groupAbort = new AbortController();
  let firstErr = null;
  const missing = [];
  const execution = startFunctional(ctx, {
    kind: 'synthesize',
    prompt,
    stage,
    agents: agents.map(functionalAgent),
    synthesizer: functionalAgent(synthesizer),
    allowPartial: Boolean(allowPartial),
    maxConcurrency: limit,
  });
  try {
    const settled = await runWithConcurrency(
      agents,
      limit,
      execution,
      async (member, i, action) => {
        const role = action?.flowMeta.flowRole || member.role || `analyst-${i + 1}`;
        let turn;
        try {
          turn = await runAgentTurn(member, prompt, {
            readonly: action?.readonly ?? true,
            schema: null,
            stage,
            groupId,
            role,
            signal: groupAbort.signal,
          });
        } catch (err) {
          if (!firstErr) firstErr = err;
          const error = err?.message || String(err);
          missing.push({ role, error });
          if (execution && !execution.result) execution.complete(action, { error });
          if (execution ? execution.result : !allowPartial) groupAbort.abort();
          return { turn: null, next: execution?.result ? null : execution?.actions[0] };
        }
        if (execution && !execution.result) {
          execution.complete(action, { status: 'done', jobId: turn.jobId, text: turn.text });
        }
        return { turn, next: execution?.result ? null : execution?.actions[0] };
      }
    );
    if (firstErr && (execution ? execution.result : !allowPartial || !settled.some(Boolean)))
      throw firstErr;
    const proposals = settled.filter(Boolean);
    const synthesis = execution?.actions[0];
    const synthPrompt = buildSynthesisPrompt(prompt, proposals, missing);
    const synthTurn = await runAgentTurn(synthesizer, synthPrompt, {
      readonly: synthesis?.readonly ?? true,
      stage,
      groupId,
      role: synthesis?.flowMeta.flowRole ?? 'synthesizer',
    });
    execution?.complete(synthesis, { status: 'done', jobId: synthTurn.jobId });
    return {
      kind: 'synthesize',
      text: synthTurn.text,
      data: synthTurn.data,
      proposals,
      synthesizer: synthTurn,
      ...(missing.length ? { partial: true, missing } : {}),
    };
  } finally {
    execution?.close();
  }
}
