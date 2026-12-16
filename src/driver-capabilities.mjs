import { AGENT_IDS, AGENT_SPECS, mapAgentSpecs } from './agent-registry.mjs';

/**
 * Single source of truth for what each target harness can actually do.
 *
 * Derived from `agent-registry.mjs` (pure data, zero driver/config imports) so `model-catalog`
 * and every driver can depend on it without creating a cycle.
 */
export const DRIVER_CAPABILITIES = Object.freeze(mapAgentSpecs((spec) => spec.capabilities));

export const DRIVER_IDS = AGENT_IDS;

/** The capability record for a target, or `null` for an unknown id. */
export function getDriverCapabilities(targetId) {
  return AGENT_SPECS[String(targetId || '').toLowerCase()]?.capabilities || null;
}

/** The declared effort set for a target, or an empty list for an unknown id. */
export function effortsForDriver(targetId) {
  return [...(getDriverCapabilities(targetId)?.efforts || [])];
}
