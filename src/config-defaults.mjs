export const TARGET_MODEL_SHORTCUTS = {
  agy: ['neon', 'carbon', 'hydrogen', 'opus', 'sonnet'],
  codex: ['sol', 'terra', 'astra', 'luna'],
  claude: ['sonnet', 'opus', 'haiku', 'fable'],
  dsh: ['flash', 'pro', 'v4.1-flash', 'v4-pro'],
  grok: ['build', 'fast'],
};

export const CONFIGURABLE_AGENT_IDS = ['agy', 'codex', 'claude', 'dsh', 'grok', 'flow'];

export const BUILTIN_CONFIG = {
  permissions: 'unrestricted',
  defaultReadonly: false,
  updateCheck: true,
  maxRetainedJobs: 50,
  agents: {
    agy: { enabled: true },
    codex: { enabled: true },
    claude: { enabled: true },
    dsh: { enabled: true },
    grok: { enabled: true },
    flow: { enabled: true },
  },
  timeouts: {
    send: '60m',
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
  },
  defaults: {
    agy: {
      model: 'gemini-4-hydrogen-medium',
      askModel: 'gemini-4-hydrogen-medium',
      effort: 'medium',
    },
    codex: {
      model: 'gpt-6.2-sol',
      effort: 'high',
      askModel: 'gpt-6.2-sol',
      askEffort: 'low',
    },
    claude: {
      model: 'sonnet',
      effort: 'high',
      askModel: 'sonnet',
      askEffort: 'low',
    },
    dsh: {
      model: 'inherit',
      effort: 'inherit',
      askModel: 'inherit',
      askEffort: 'inherit',
      provider: 'deepseek-official',
    },
    grok: {
      model: 'inherit',
      effort: 'high',
      askModel: 'inherit',
      askEffort: 'low',
    },
  },
  mappings: {
    agy: {
      'gemini-4-neon': 'gemini-4-neon-medium',
      neon: 'gemini-4-neon-medium',
      'gemini-4-carbon': 'gemini-4-carbon-medium',
      carbon: 'gemini-4-carbon-medium',
      'gemini-4-hydrogen': 'gemini-4-hydrogen-medium',
      hydrogen: 'gemini-4-hydrogen-medium',
      'claude-opus-5-5': 'claude-opus-5-5-medium',
      opus: 'claude-opus-5-5-medium',
      'claude-sonnet-5-5': 'claude-sonnet-5-5-medium',
      sonnet: 'claude-sonnet-5-5-medium',
    },
    codex: {
      sol: 'gpt-6.2-sol',
      terra: 'gpt-6.1-terra',
      astra: 'gpt-6.2-astra',
      luna: 'gpt-6-luna',
      spark: 'gpt-5.3-codex-spark',
    },
    claude: {
      sonnet: 'sonnet',
      'sonnet5.5': 'sonnet',
      'sonnet-5.5': 'sonnet',
      opus: 'opus',
      'opus5.5': 'opus',
      'opus-5.5': 'opus',
      haiku: 'haiku',
      fable: 'fable',
    },
    dsh: {
      flash: 'deepseek-flash',
      'v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      pro: 'deepseek-v4-pro',
      'v4-pro': 'deepseek-v4-pro',
    },
    grok: {
      build: 'grok-4.7',
      fast: 'grok-4.7-build-fast',
    },
  },
};
