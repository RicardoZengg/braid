/** Preset predicate shared by primitives and the extracted synthesize implementation. */
export function isAgentPreset(candidate) {
  return typeof candidate === 'function' && candidate.isBraidAgent === true;
}
