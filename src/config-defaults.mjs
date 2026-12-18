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
  defaults: mapAgentSpecs((spec) => ({ ...spec.defaults })),
  mappings: mapAgentSpecs((spec) => ({ ...spec.mappings })),
};
