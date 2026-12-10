/* Stable flow-error evidence: one shape for every `braid flow` failure the caller can act on.
   Exit codes are part of the CLI contract, so they are derived from the code here,
   not at call sites. */

export const FLOW_EXIT_CODES = { conflict: 2, invalid_stage: 2, unknown_flow: 3 };

const EXIT_2_CODES = new Set([
  'staged_flow_conflict',
  'invalid_stage',
  'invalid_stage_key',
  'invalid_stage_output',
  'invalid_stage_path',
  'unknown_stage',
  'malformed_stage_output',
]);
const EXIT_3_CODES = new Set(['unknown_flow', 'flow_not_found']);

export class FlowError extends Error {
  constructor(code, { why = '', expected = null, nextSteps = [] } = {}) {
    super(why || code);
    this.name = 'FlowError';
    this.code = code;
    this.why = why || code;
    this.expected = expected;
    this.nextSteps = Array.isArray(nextSteps) ? nextSteps : [nextSteps];
  }

  get evidence() {
    return { code: this.code, why: this.why, expected: this.expected, nextSteps: this.nextSteps };
  }
}

export function flowExitCode(code) {
  const base = String(code || '').split(':')[0];
  if (EXIT_2_CODES.has(base)) return FLOW_EXIT_CODES.invalid_stage;
  if (EXIT_3_CODES.has(base)) return FLOW_EXIT_CODES.unknown_flow;
  return 1;
}

/** Map a FlowError to JSON evidence. Only `want: true` (dangerous acceptance) re-throws. */
export async function startFlow(run, { want = false } = {}) {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (!(error instanceof FlowError)) throw error;
    if (want === true) throw error;
    return { ok: false, error: error.evidence, exit_code: flowExitCode(error.code) };
  }
}
