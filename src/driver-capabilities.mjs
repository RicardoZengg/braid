/**
 * Single source of truth for what each target harness can actually do.
 *
 * Pure data plus tiny lookups: this module must not import drivers, config, or Node built-ins so
 * `model-catalog` and every driver can depend on it without creating a cycle.
 */
export const DRIVER_CAPABILITIES = Object.freeze({
  agy: Object.freeze({
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
    supportsResume: true,
    supportsSandbox: true,
    defaultContextLimit: 1_000_000,
    supportsContextSuffix: false,
  }),
  codex: Object.freeze({
    efforts: Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
    supportsResume: true,
    supportsSandbox: true,
    defaultContextLimit: 400_000,
    supportsContextSuffix: false,
  }),
  claude: Object.freeze({
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    supportsResume: true,
    supportsSandbox: true,
    defaultContextLimit: 200_000,
    supportsContextSuffix: true,
  }),
  dsh: Object.freeze({
    efforts: Object.freeze(['off', 'low', 'high', 'max']),
    supportsResume: true,
    supportsSandbox: true,
    defaultContextLimit: 1_048_576,
    supportsContextSuffix: false,
  }),
  grok: Object.freeze({
    efforts: Object.freeze(['low', 'medium', 'high']),
    supportsResume: true,
    supportsSandbox: true,
    defaultContextLimit: 256_000,
    supportsContextSuffix: false,
  }),
});

export const DRIVER_IDS = Object.freeze(Object.keys(DRIVER_CAPABILITIES));

/** The capability record for a target, or `null` for an unknown id. */
export function getDriverCapabilities(targetId) {
  return DRIVER_CAPABILITIES[String(targetId || '').toLowerCase()] || null;
}

/** The declared effort set for a target, or an empty list for an unknown id. */
export function effortsForDriver(targetId) {
  return [...(getDriverCapabilities(targetId)?.efforts || [])];
}
