/* synthesize(): blind proposals in parallel, then one synthesizer turn.
   Extracted from primitives.mjs to keep that module under the 600-line gate. */
import { isAgentPreset } from './agent-preset.mjs';
import {
  ensureFlowContext,
  publishFlowStage,
  requireNonEmptyPrompt,
  runAgentTurn,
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

async function runWithConcurrency(items, limit, run) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await run(items[index], index);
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
  const settled = await runWithConcurrency(agents, limit, async (member, i) => {
    const role = member.role || `analyst-${i + 1}`;
    try {
      return await runAgentTurn(member, prompt, {
        readonly: true,
        schema: null,
        stage,
        groupId,
        role,
        signal: groupAbort.signal,
      });
    } catch (err) {
      if (!firstErr) firstErr = err;
      if (!allowPartial) groupAbort.abort();
      missing.push({ role, error: err?.message || String(err) });
      return null;
    }
  });
  if (firstErr && (!allowPartial || !settled.some(Boolean))) throw firstErr;
  const proposals = settled.filter(Boolean);

  const synthPrompt = buildSynthesisPrompt(prompt, proposals, missing);
  const synthTurn = await runAgentTurn(synthesizer, synthPrompt, {
    readonly: true,
    stage,
    groupId,
    role: 'synthesizer',
  });
  const result = {
    kind: 'synthesize',
    text: synthTurn.text,
    data: synthTurn.data,
    proposals,
    synthesizer: synthTurn,
  };
  if (missing.length) {
    result.partial = true;
    result.missing = missing;
  }
  return result;
}
