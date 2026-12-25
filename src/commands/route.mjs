import fs from 'node:fs';
import { die } from '../cli-args.mjs';
import { loadEffectiveConfig } from '../config.mjs';
import { dispatchAutoSafeRoute, evaluateRoute, resolveEffectiveRouting } from '../routing.mjs';
import { getActiveCooldowns, readRoutingState, resetRoutingState } from '../routing-state.mjs';

function loadRoutePrompt(opts) {
  if (opts.prompt !== undefined) return String(opts.prompt);
  if (opts.promptFile !== undefined) {
    try {
      return fs.readFileSync(opts.promptFile, 'utf8');
    } catch (err) {
      die(`cannot read --prompt-file "${opts.promptFile}": ${err.message}`);
    }
  }
  if (opts.stdin) return fs.readFileSync(0, 'utf8');
  return '';
}

function parseRouteFiles(raw) {
  const items = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const files = [];
  for (const item of items) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim();
      if (trimmed) files.push(trimmed);
    }
  }
  return files;
}

function formatRouteText(result) {
  const lines = [
    `decision: ${result.decision}`,
    `mode: ${result.mode} | scenario: ${result.scenario} | isolation: ` +
      `${result.required_isolation} | caller_host: ${result.caller_host || '-'}`,
  ];
  if (result.recommended) {
    const rec = result.recommended;
    const options = rec.isolation_options.length ? rec.isolation_options.join(',') : 'none';
    lines.push(
      `recommended: ${rec.target} (model: ${rec.model || '-'}, effort: ${rec.effort || '-'}) ` +
        `isolation_options: ${options}`
    );
  } else {
    lines.push('recommended: (none — keep local)');
  }
  if (typeof result.routing_depth === 'number') {
    const budget = result.session_budget;
    const budgetText = budget
      ? ` | session_budget: ${budget.used}/${budget.limit} (remaining ${budget.remaining})`
      : '';
    lines.push(`routing_depth: ${result.routing_depth}${budgetText}`);
  }
  if (result.auto_safe_isolation) {
    lines.push(`auto_safe_isolation: ${result.auto_safe_isolation}`);
  }
  if (result.dispatched !== undefined) {
    const reason = result.reason ? ` (${result.reason})` : '';
    lines.push(`dispatched: ${result.dispatched === true}${reason}`);
  }
  if (result.error) lines.push(`error: ${result.error}`);
  if (result.job_id) lines.push(`job_id: ${result.job_id}`);
  if (result.matched_rules.length) {
    lines.push(`matched_rules: ${result.matched_rules.join(', ')}`);
  }
  if (result.redaction.has_secrets) {
    lines.push(
      `redaction: ${result.redaction.detected_count} secret(s) detected ` +
        `(${result.redaction.types.join(', ')})`
    );
  }
  if (result.excluded.length) {
    lines.push('excluded:');
    for (const item of result.excluded) {
      lines.push(`  - ${item.target}: ${item.reasons.join(', ')}`);
    }
  }
  lines.push(`summary: ${result.summary}`);
  return lines.join('\n') + '\n';
}

function routeRequest(opts, cwd) {
  return {
    cwd,
    scenario: opts.scenario ?? opts._[0] ?? 'default',
    prompt: loadRoutePrompt(opts),
    callerHost: opts.callerHost || process.env.BRAID_CALLER_HOST || null,
    requireReadonly: opts.readonly === true,
    requireWorktree: Boolean(opts.worktree),
    worktree: opts.worktree,
    effort: opts.effort || null,
    files: parseRouteFiles(opts.files),
    sessionId: opts.session || null,
    configPath: opts.config || null,
  };
}

function loadRouteConfig(opts, cwd) {
  return loadEffectiveConfig({
    workspaceRoot: cwd,
    explicitConfigPath: opts.config,
  }).config;
}

function cmdRouteCooldown(opts) {
  const now = Date.now();
  const state = readRoutingState({ now });
  const config = loadRouteConfig(opts, process.cwd());
  const cooldowns = getActiveCooldowns({ now });
  const sessions = Object.entries(state.sessions).map(([session_key, entry]) => ({
    session_key,
    count: entry.count,
    updated_at: entry.updated_at,
  }));
  const effectiveRouting = resolveEffectiveRouting(config.routing);
  const report = {
    now,
    cooldowns,
    sessions,
    max_auto_delegates_per_session: effectiveRouting?.maxAutoDelegatesPerSession ?? 3,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  const lines = [`active cooldowns: ${cooldowns.length}`];
  for (const item of cooldowns) {
    lines.push(
      `  - ${item.target}::${item.model || 'default'} until ` +
        `${new Date(item.cooled_until).toISOString()} (${item.last_reason || '-'})`
    );
  }
  lines.push(`session auto-delegates: ${sessions.length}`);
  for (const item of sessions) {
    lines.push(`  - ${item.session_key}: ${item.count}/${report.max_auto_delegates_per_session}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

function cmdRouteReset(opts) {
  const result = resetRoutingState({
    target: opts.target || null,
    model: opts.model || null,
    sessions: opts.all === true,
    all: opts.all === true,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  process.stdout.write(
    `routing state reset: ${result.removed_cooldowns} cooldown(s), ` +
      `sessions ${result.sessions_reset ? 'cleared' : 'kept'}\n`
  );
}

export async function cmdRoute(opts) {
  if (opts._[0] === 'cooldown') return cmdRouteCooldown(opts);
  if (opts._[0] === 'reset') return cmdRouteReset(opts);
  const cwd = process.cwd();
  const config = loadRouteConfig(opts, cwd);
  const request = routeRequest(opts, cwd);
  let result;
  if (opts.execute === true) {
    const outcome = await dispatchAutoSafeRoute(request, { config });
    result = { ...(outcome.evaluation || outcome), dispatched: outcome.dispatched === true };
    if (outcome.reason) result.reason = outcome.reason;
    if (outcome.error) {
      result.error = outcome.error;
      process.exitCode = 1;
    }
    if (outcome.job) {
      result.job_id = outcome.job.id;
      result.job = outcome.job;
    }
  } else {
    result = evaluateRoute(request, { config });
  }
  process.stdout.write(
    opts.json ? JSON.stringify(result, null, 2) + '\n' : formatRouteText(result)
  );
}
