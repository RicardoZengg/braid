import { AGENT_IDS, mapAgentSpecs } from './agent-registry.mjs';

export const TARGET_MODEL_SHORTCUTS = mapAgentSpecs((spec) => [...spec.shortcuts]);

export const CONFIGURABLE_AGENT_IDS = [...AGENT_IDS];

export const BUILTIN_CONFIG = {
  permissions: 'unrestricted',
  defaultReadonly: false,
  updateCheck: true,
  maxRetainedJobs: 50,
  maxRetainedDays: 5,
  pruneDeletedHostSessions: true,
  agents: mapAgentSpecs(() => ({ enabled: true })),
  timeouts: {
    send: 'none',
    ask: '2m',
  },
  ui: {
    lang: 'auto',
    responseLanguage: 'auto',
    palette: 'claude',
    theme: 'system',
    defaultScope: 'auto',
    groupThreads: true,
    quickBarDefaultOpen: true,
    notifyOnFinish: false,
    soundOnFinish: 'off',
    hideCostWarnings: false,
    showSecondaryAgents: false,
  },
  callbacks: {
    webhookUrl: null,
    command: null,
    events: ['done', 'error', 'attention', 'waiting_approval'],
    timeoutMs: 5000,
  },
  dshReportReinject: false,
  routing: {
    mode: 'suggest', // Legal values: 'off' | 'suggest' | 'auto_safe' (explicit opt-in only)
    activeProfile: null,
    profiles: {},
    candidates: [],
    scenarios: {},
    autoSafeScenarios: [],
    maxAutoDelegatesPerSession: 3, // 1..20
    denyPaths: [],
    denyPatterns: [],
    cooldown: {
      enabled: true,
      failureThreshold: 2, // 1..10
      windowMs: 900_000, // 15 min failure window
      durationMs: 300_000, // 5 min cooldown
    },
  },
  defaults: mapAgentSpecs((spec) => ({ ...spec.defaults })),
  mappings: mapAgentSpecs((spec) => ({ ...spec.mappings })),
};
