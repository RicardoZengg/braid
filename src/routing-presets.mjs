// Workbench templates are opt-in. They never change the built-in routing mode or whitelist.
const balanced = {
  architect: ['codex', 'agy'],
  implement: ['dsh', 'codex'],
  debug: ['codex', 'dsh'],
  review: ['agy', 'codex'],
  research: ['grok', 'agy'],
  search: ['grok', 'agy'],
  frontend: ['agy', 'codex'],
  refactor: ['dsh', 'agy'],
  test: ['dsh', 'codex'],
};

function preset(candidates, overrides, lightweight, fast = false) {
  const scenarios = {};
  for (const [name, chain] of Object.entries(balanced)) {
    const useAskModel = lightweight.includes(name);
    scenarios[name] = {
      candidates: overrides[name] ?? chain,
      requireIsolation: ['implement', 'frontend', 'refactor', 'test'].includes(name)
        ? 'worktree'
        : 'readonly',
      effort: useAskModel
        ? !fast && ['research', 'search'].includes(name)
          ? 'medium'
          : 'low'
        : 'high',
      useAskModel,
    };
  }
  return { candidates, scenarios };
}

export const ROUTING_PRESETS = {
  balanced: preset(['dsh', 'codex', 'agy', 'grok'], {}, ['research', 'search', 'refactor', 'test']),
  economy: preset(
    ['dsh', 'agy', 'codex', 'grok'],
    { review: ['dsh', 'agy'], debug: ['dsh', 'codex'], research: ['dsh', 'agy'] },
    ['review', 'implement', 'research', 'search', 'frontend', 'refactor', 'test'],
    true
  ),
  flagship: preset(
    ['codex', 'agy', 'dsh', 'grok'],
    {
      implement: ['codex', 'agy'],
      debug: ['codex', 'agy'],
      test: ['codex', 'dsh'],
      refactor: ['codex', 'agy'],
    },
    []
  ),
  speed: preset(
    ['dsh', 'agy', 'grok', 'codex'],
    { architect: ['agy', 'codex'], debug: ['dsh', 'codex'], review: ['agy', 'dsh'] },
    Object.keys(balanced),
    true
  ),
};
