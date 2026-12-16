/**
 * Single source of truth for declarative host metadata and normalization.
 *
 * Pure leaf module (zero project imports) so installers, host session resolvers,
 * deleted-session sync, CLI receipt formatters, and worker delivery hooks can all
 * derive from it without import cycles.
 */
export const HOST_SPECS = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    displayName: 'Antigravity',
    aliases: Object.freeze(['antigravity']),
    installable: true,
    supportsUi: true,
    supportsReinject: false,
    supportsThemeObserver: false,
    receiptKind: 'agy',
  }),
  codex: Object.freeze({
    id: 'codex',
    displayName: 'Codex',
    aliases: Object.freeze(['codex-cli', 'codex-mcp-client']),
    installable: true,
    supportsUi: true,
    supportsReinject: false,
    supportsThemeObserver: false,
    receiptKind: 'codex',
  }),
  dsh: Object.freeze({
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    aliases: Object.freeze(['deepseek-harness']),
    installable: true,
    supportsUi: true,
    supportsReinject: true,
    supportsThemeObserver: true,
    receiptKind: 'dsh',
  }),
  claude: Object.freeze({
    id: 'claude',
    displayName: 'Claude Code',
    aliases: Object.freeze(['claude-code']),
    installable: true,
    supportsUi: false,
    supportsReinject: false,
    supportsThemeObserver: false,
    receiptKind: 'manifest',
  }),
  grok: Object.freeze({
    id: 'grok',
    displayName: 'Grok Build',
    aliases: Object.freeze(['grok-cli']),
    installable: true,
    supportsUi: false,
    supportsReinject: false,
    supportsThemeObserver: false,
    receiptKind: 'manifest',
  }),
});

export const HOST_IDS = Object.freeze(Object.keys(HOST_SPECS));

const HOST_ALIAS_TO_ID = new Map([
  ['cli', 'cli'],
  ['__cli__', 'cli'],
]);
for (const spec of Object.values(HOST_SPECS)) {
  HOST_ALIAS_TO_ID.set(spec.id, spec.id);
  for (const alias of spec.aliases) {
    HOST_ALIAS_TO_ID.set(alias, spec.id);
  }
}

export function normalizeHostId(raw) {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!normalized) return null;
  return HOST_ALIAS_TO_ID.get(normalized) || normalized;
}

export function getHostSpec(hostId) {
  const id = normalizeHostId(hostId);
  return id && Object.hasOwn(HOST_SPECS, id) ? HOST_SPECS[id] : null;
}

export function hostSupportsReinject(hostId) {
  return Boolean(getHostSpec(hostId)?.supportsReinject);
}
