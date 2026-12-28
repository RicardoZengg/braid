import path from 'node:path';

/**
 * Single source of truth for declarative target-agent metadata.
 *
 * Pure data + path helpers (imports only `node:path`) so drivers, capabilities, config defaults,
 * binary discovery, model catalog, and CLI contract checks can all derive from it without cycles.
 */
export const AGENT_SPECS = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    displayName: 'Google Antigravity CLI',
    installHint:
      'AGY CLI was not found. Install it from https://antigravity.google/docs/cli/install ' +
      'and verify with `agy --version`.',
    capabilities: Object.freeze({
      efforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
      supportsResume: true,
      nativeSteer: false,
      supportsSandbox: true,
      readonly: true,
      defaultContextLimit: 1_000_000,
      supportsContextSuffix: false,
      effortEncodedInModel: true,
    }),
    usageAccounting: Object.freeze({
      mode: 'additive',
      rejectCumulativeContext: false,
      hasCacheWriteTokens: false,
    }),
    pricingFamily: 'gemini',
    helpProbeTimeoutMs: 5000,
    iconFamily: 'google',
    skill: Object.freeze({
      title: 'Google Antigravity (`agy`)',
      defaultNote: '`~/.braid/config.json` and `<workspace>/.braid/config.json` defaults',
      effortsNote:
        'supported `--effort`: `low`, `medium`, `high`, `xhigh` (`xhigh` on `neon`, `hydrogen`)',
      strengths:
        'Delegate repository-wide research, multimodal/large-context analysis, code review, ' +
        'or implementation tasks to Google Antigravity CLI.',
      agySelfNote:
        'Use when you need explicit `--model` or `--effort` selection not exposed by ' +
        'built-in subagents, or a detached braid session.',
    }),
    binary: Object.freeze({
      envVar: 'AGY_BIN',
      binName: 'agy',
      phase: 1,
      winProgramSubpath: Object.freeze(['Antigravity', 'bin', 'agy']),
      posixFallbacks: (home) => [
        path.join(home, '.local', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
      ],
    }),
    shortcuts: Object.freeze(['neon', 'carbon', 'hydrogen', 'opus', 'sonnet']),
    defaults: Object.freeze({
      model: 'gemini-4-hydrogen-medium',
      askModel: 'gemini-4-hydrogen-medium',
      effort: 'medium',
    }),
    mappings: Object.freeze({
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
    }),
    contract: Object.freeze([
      Object.freeze({
        args: Object.freeze(['--help']),
        requiredFlags: Object.freeze([
          '--print',
          '--model',
          '--output-format',
          '--print-timeout',
          '--add-dir',
          '--conversation',
          '--mode',
          '--dangerously-skip-permissions',
          '--sandbox',
        ]),
      }),
    ]),
  }),

  codex: Object.freeze({
    id: 'codex',
    displayName: 'OpenAI Codex CLI',
    installHint:
      'Codex CLI was not found. Install `@openai/codex` or Codex.app ' +
      'and verify with `codex --version`.',
    capabilities: Object.freeze({
      efforts: Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
      supportsResume: true,
      nativeSteer: false,
      supportsSandbox: true,
      readonly: true,
      defaultContextLimit: 400_000,
      supportsContextSuffix: false,
      effortEncodedInModel: false,
    }),
    usageAccounting: Object.freeze({
      mode: 'inclusive_cached',
      rejectCumulativeContext: true,
      hasCacheWriteTokens: false,
    }),
    pricingFamily: 'openai',
    helpProbeTimeoutMs: 5000,
    iconFamily: 'openai',
    skill: Object.freeze({
      title: 'OpenAI Codex (`codex`)',
      defaultNote:
        '`~/.braid/config.json` and `<workspace>/.braid/config.json` defaults; ' +
        'pass `inherit` to defer to Codex CLI settings',
      effortsNote: 'supported `--effort`: `low`, `medium`, `high`, `xhigh`',
      strengths:
        'Delegate code review, second-opinion debugging, repository research, ' +
        'scoped implementation tasks, or (only when explicitly requested via Codex) ' +
        'raster image generation/editing to OpenAI Codex CLI.',
      codexSelfNote:
        'Use when you need explicit model/effort selection or an isolated detached braid session.',
      agyExtraSection:
        '\n## 4. Raster Image Generation & Editing (Explicit Opt-In)\n\n' +
        '- **Only when the user explicitly asks to generate or edit an image via Codex / ' +
        "`braid-codex`** (never hijack generic image requests meant for the host's default " +
        "image tools): read `references/draw.md` (in this skill's directory) before " +
        'dispatching.\n' +
        '- Covers built-in `$imagegen` (`image_gen` on ChatGPT subscription, no ' +
        '`OPENAI_API_KEY`), `--effort low` writable dispatch, transparent alpha output, ' +
        'and multi-turn visual edits via `continue`.\n',
      codexExtraSection:
        '\n## 3. Raster Image Generation & Editing (Non-Codex Hosts, Explicit Opt-In)\n\n' +
        '- **Only when running in a non-Codex host (such as Claude Code or DeepSeek Harness) ' +
        'and the user explicitly asks to generate or edit an image via Codex**: read ' +
        "`<skill-dir>/references/draw.md` (`references/draw.md` in this skill's directory) " +
        'before dispatching. Inside Codex itself, use `$imagegen` directly instead of ' +
        'delegating.\n',
      referenceDocs: Object.freeze(['draw.md']),
    }),
    binary: Object.freeze({
      envVar: 'CODEX_BIN',
      binName: 'codex',
      phase: 1,
      winProgramSubpath: Object.freeze(['Codex', 'bin', 'codex']),
      posixFallbacks: (home) => [
        '/opt/homebrew/bin/codex',
        path.join(home, '.local', 'bin', 'codex'),
        '/usr/local/bin/codex',
        '/Applications/Codex.app/Contents/Resources/codex',
      ],
    }),
    shortcuts: Object.freeze(['sol', 'terra', 'astra', 'luna']),
    defaults: Object.freeze({
      model: 'gpt-6.2-sol',
      effort: 'high',
      askModel: 'gpt-6.2-sol',
      askEffort: 'low',
    }),
    mappings: Object.freeze({
      sol: 'gpt-6.2-sol',
      terra: 'gpt-6.1-terra',
      astra: 'gpt-6.2-astra',
      luna: 'gpt-6-luna',
      spark: 'gpt-5.3-codex-spark',
    }),
    contract: Object.freeze([
      Object.freeze({
        args: Object.freeze(['exec', '--help']),
        requiredFlags: Object.freeze([
          '--json',
          '--ephemeral',
          '--skip-git-repo-check',
          '--dangerously-bypass-approvals-and-sandbox',
          '--sandbox',
          '--config',
          '--model',
        ]),
      }),
      Object.freeze({
        args: Object.freeze(['exec', 'resume', '--help']),
        requiredFlags: Object.freeze([
          '--json',
          '--skip-git-repo-check',
          '--dangerously-bypass-approvals-and-sandbox',
          '--config',
          '--model',
        ]),
      }),
    ]),
  }),

  claude: Object.freeze({
    id: 'claude',
    displayName: 'Anthropic Claude Code CLI',
    installHint:
      'Claude Code CLI was not found. Install `@anthropic-ai/claude-code` or ' +
      '`brew install claude` and verify with `claude --version`.',
    capabilities: Object.freeze({
      efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
      supportsResume: true,
      nativeSteer: false,
      supportsSandbox: true,
      readonly: true,
      defaultContextLimit: 200_000,
      supportsContextSuffix: true,
      effortEncodedInModel: false,
    }),
    usageAccounting: Object.freeze({
      mode: 'additive',
      rejectCumulativeContext: false,
      hasCacheWriteTokens: true,
    }),
    pricingFamily: 'anthropic',
    helpProbeTimeoutMs: 5000,
    iconFamily: 'claude',
    skill: Object.freeze({
      title: 'Anthropic Claude Code (`claude`)',
      defaultNote:
        '`~/.braid/config.json` and `<workspace>/.braid/config.json` defaults; ' +
        'pass `inherit` to use Claude Code settings default',
      effortsNote: 'supported `--effort`: `low`, `medium`, `high`, `xhigh`, `max`',
      strengths:
        'Delegate code review, architectural analysis, repository debugging, ' +
        'or scoped implementation tasks to Anthropic Claude Code CLI.',
    }),
    binary: Object.freeze({
      envVar: 'CLAUDE_BIN',
      binName: 'claude',
      phase: 1,
      winProgramSubpath: Object.freeze(['claude', 'bin', 'claude']),
      posixFallbacks: (home) => [
        '/opt/homebrew/bin/claude',
        path.join(home, '.local', 'bin', 'claude'),
        '/usr/local/bin/claude',
      ],
    }),
    shortcuts: Object.freeze(['sonnet', 'opus', 'haiku', 'fable']),
    defaults: Object.freeze({
      model: 'sonnet',
      effort: 'high',
      askModel: 'sonnet',
      askEffort: 'low',
    }),
    mappings: Object.freeze({
      sonnet: 'sonnet',
      'sonnet5.5': 'sonnet',
      'sonnet-5.5': 'sonnet',
      opus: 'opus',
      'opus5.5': 'opus',
      'opus-5.5': 'opus',
      haiku: 'haiku',
      fable: 'fable',
    }),
    contract: Object.freeze([
      Object.freeze({
        args: Object.freeze(['--help']),
        requiredFlags: Object.freeze([
          '--print',
          '--output-format',
          '--verbose',
          '--add-dir',
          '--resume',
          '--model',
          '--effort',
          '--permission-mode',
          '--permission-prompts',
          '--dangerously-skip-permissions',
          '--restricted',
          '--disallowed-tools',
          '--no-session-persistence',
        ]),
      }),
    ]),
  }),

  dsh: Object.freeze({
    id: 'dsh',
    displayName: 'DeepSeek Harness CLI',
    installHint:
      'DeepSeek Harness CLI (`dsh`) was not found. ' +
      'Install DeepSeek Harness and verify with `dsh --version`.',
    capabilities: Object.freeze({
      efforts: Object.freeze(['off', 'low', 'high', 'max']),
      supportsResume: true,
      nativeSteer: false,
      supportsSandbox: true,
      readonly: true,
      defaultContextLimit: 1_048_576,
      supportsContextSuffix: false,
      effortEncodedInModel: false,
    }),
    usageAccounting: Object.freeze({
      mode: 'additive',
      rejectCumulativeContext: false,
      hasCacheWriteTokens: false,
    }),
    pricingFamily: 'deepseek',
    helpProbeTimeoutMs: 15000,
    iconFamily: 'deepseek',
    skill: Object.freeze({
      title: 'DeepSeek Harness (`dsh`)',
      defaultNote:
        'defaults to `inherit` so `dsh --profile headless` uses your configured ' +
        'DeepSeek Harness provider/model without overriding `~/.dsh`',
      effortsNote: 'supported `--effort`: `off`, `low`, `high`, `max`',
      strengths:
        'Delegate repository research, verification, second-opinion debugging, ' +
        'or implementation tasks to DeepSeek Harness CLI.',
    }),
    binary: Object.freeze({
      envVar: 'DSH_BIN',
      binName: 'dsh',
      phase: 1,
      winProgramSubpath: Object.freeze([
        'DeepSeek Harness',
        'resources',
        'runtime',
        'cli',
        'bin',
        'dsh',
      ]),
      posixFallbacks: (home) => [
        '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
        path.join(home, '.local', 'bin', 'dsh'),
        '/opt/homebrew/bin/dsh',
      ],
    }),
    shortcuts: Object.freeze(['flash', 'pro', 'v4.1-flash', 'v4-pro']),
    defaults: Object.freeze({
      model: 'inherit',
      effort: 'inherit',
      askModel: 'inherit',
      askEffort: 'inherit',
      provider: 'deepseek-official',
    }),
    mappings: Object.freeze({
      flash: 'deepseek-flash',
      'v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      pro: 'deepseek-v4-pro',
      'v4-pro': 'deepseek-v4-pro',
    }),
    contract: Object.freeze([
      Object.freeze({
        args: Object.freeze(['--help']),
        requiredFlags: Object.freeze(['--profile', '--patch']),
      }),
      Object.freeze({
        args: Object.freeze(['--profile', 'headless', '--help']),
        requiredFlags: Object.freeze([
          '--json',
          '--session-id',
          '--permission-mode',
          '--approval-policy',
          '--add-dir',
        ]),
      }),
    ]),
  }),

  grok: Object.freeze({
    id: 'grok',
    displayName: 'xAI Grok Build CLI',
    installHint:
      'Grok Build CLI (`grok`) was not found. Install from https://x.ai/cli and verify with ' +
      '`grok --version`.',
    capabilities: Object.freeze({
      efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
      supportsResume: true,
      nativeSteer: false,
      supportsSandbox: true,
      readonly: true,
      defaultContextLimit: 256_000,
      supportsContextSuffix: false,
      effortEncodedInModel: false,
    }),
    usageAccounting: Object.freeze({
      mode: 'additive',
      rejectCumulativeContext: false,
      hasCacheWriteTokens: false,
    }),
    pricingFamily: 'xai',
    helpProbeTimeoutMs: 5000,
    iconFamily: 'grok',
    skill: Object.freeze({
      title: 'xAI Grok Build (`grok`)',
      defaultNote:
        'defaults to `inherit` so `grok -p` uses your configured ' +
        'Grok Build model without overriding `~/.grok`',
      effortsNote: 'supported `--effort`: `low`, `medium`, `high`, `xhigh`, `max`',
      strengths:
        'Delegate repository research, fast code review, real-time web/X research and ' +
        'verification, second-opinion debugging, or scoped implementation tasks to ' +
        'Grok Build CLI.',
      agyExtraSection:
        '\n## 4. Real-Time Web & X Research (Native Capability)\n\n' +
        "- Read `references/live-search.md` (in this skill's directory) before dispatching " +
        'live web/X research (`web_search`, `web_fetch`, `open_page`, ' +
        '`x_keyword_search`, `x_semantic_search`, `x_user_search`, `x_thread_fetch`).\n',
      codexExtraSection:
        '\n## 3. Real-Time Web & X Research (Native Capability)\n\n' +
        '- Read `<skill-dir>/references/live-search.md` (`references/live-search.md` in this ' +
        "skill's directory) before dispatching live web/X research.\n",
      referenceDocs: Object.freeze(['live-search.md']),
    }),
    binary: Object.freeze({
      envVar: 'GROK_BIN',
      binName: 'grok',
      phase: 1,
      winProgramSubpath: Object.freeze(['Grok', 'bin', 'grok']),
      winFallbacks: (home) => [path.join(home, '.grok', 'bin', 'grok')],
      posixFallbacks: (home) => [
        path.join(home, '.grok', 'bin', 'grok'),
        path.join(home, '.local', 'bin', 'grok'),
        '/opt/homebrew/bin/grok',
        '/usr/local/bin/grok',
      ],
    }),
    shortcuts: Object.freeze(['build', 'fast']),
    defaults: Object.freeze({
      model: 'inherit',
      effort: 'high',
      askModel: 'inherit',
      askEffort: 'low',
    }),
    mappings: Object.freeze({
      build: 'grok-4.7',
      fast: 'grok-4.7-build-fast',
    }),
    contract: Object.freeze([
      Object.freeze({
        args: Object.freeze(['--help']),
        requiredFlags: Object.freeze([
          '--single',
          '--output-format',
          '--cwd',
          '--resume',
          '--model',
          '--reasoning-effort',
          '--permission-mode',
          '--always-approve',
          '--disallowed-tools',
          '--deny',
          '--sandbox',
        ]),
      }),
    ]),
  }),
});

export const AGENT_IDS = Object.freeze(Object.keys(AGENT_SPECS));

export function getAgentSpec(targetId) {
  return AGENT_SPECS[String(targetId || '').toLowerCase()] || null;
}

export function mapAgentSpecs(selector) {
  return Object.fromEntries(AGENT_IDS.map((id) => [id, selector(AGENT_SPECS[id], id)]));
}
