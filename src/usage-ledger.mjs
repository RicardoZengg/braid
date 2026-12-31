import { getAgentSpec } from './agent-registry.mjs';
import { listAllTrajectories } from './job-manage.mjs';
import { loadTrajectoryJobs, repoRoot } from './job-store.mjs';
import { invokeNativeReadonlyQuery } from './native-core.mjs';
import { resolveFamilyTrajectories } from './repo-family.mjs';
import { resolveBoardWorkspace } from './sidebar-state.mjs';

function pickNum(...candidates) {
  for (const v of candidates) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return 0;
}

export function normalizeJobUsage(job) {
  const u = job && job.usage && typeof job.usage === 'object' ? job.usage : {};
  const input = pickNum(u.input_tokens, u.inputTokens, u.prompt_tokens, u.input);
  const output = pickNum(u.output_tokens, u.outputTokens, u.completion_tokens, u.output);
  const cached = pickNum(
    u.cached_input_tokens,
    u.cached_tokens,
    u.cache_read_input_tokens,
    u.cachedTokens,
    u.cacheReadTokens
  );
  const cost = pickNum(
    job && job.native && job.native.total_cost_usd,
    job && job.total_cost_usd,
    u.total_cost_usd
  );
  const hasAny = Boolean((job && job.usage) || cost > 0);
  const accounting = getAgentSpec(job?.target)?.usageAccounting;
  // Additive harnesses report uncached input next to a separate cache count; inclusive-cached
  // harnesses fold the cached prefix into `input_tokens`, so adding it would double count.
  const separateCache =
    typeof u.input_includes_cache === 'boolean'
      ? !u.input_includes_cache
      : accounting?.mode === 'additive';
  return {
    has_usage: hasAny,
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    total_tokens: input + output + (separateCache ? cached : 0),
    cost_usd: cost,
  };
}

function collectJobsForLedger(workspace, allWorkspaces) {
  const seen = new Set();
  const jobs = [];
  const pushJob = (j) => {
    if (!j?.id || seen.has(j.id)) return;
    seen.add(j.id);
    jobs.push(j);
  };
  if (allWorkspaces) {
    for (const traj of listAllTrajectories({ activeWorkspace: workspace || null })) {
      for (const j of loadTrajectoryJobs(traj.trajectory_dir, { strict: true })) pushJob(j);
    }
    return jobs;
  }
  const root = repoRoot(resolveBoardWorkspace(workspace));
  for (const entry of resolveFamilyTrajectories(root)) {
    for (const j of loadTrajectoryJobs(entry.trajectory_dir, { strict: true })) pushJob(j);
  }
  return jobs;
}

export function collectUsageLedger({ workspace = null, allWorkspaces = false, days = 30 } = {}) {
  const parsedDays = Number(days);
  const windowDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : null;
  // No workspace and no explicit "all" scope means "nothing to report" — never the daemon cwd.
  if (!allWorkspaces && !workspace) {
    return {
      ok: true,
      scope: 'workspace',
      window_days: windowDays,
      totals: {
        jobs: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        cost_usd: 0,
      },
      by_target: {},
    };
  }
  const now = new Date().toISOString();
  const jobs = collectJobsForLedger(workspace, allWorkspaces);
  // Family membership has already been checked; a worktree's cwd is not the ledger scope.
  return invokeNativeReadonlyQuery('query.usage', {
    jobs: allWorkspaces ? jobs : jobs.map((job) => ({ ...job, workspace })),
    ...(allWorkspaces ? {} : { workspace }),
    all: Boolean(allWorkspaces),
    days: windowDays ?? 0,
    now,
  });
}

export function cmdUsage(opts) {
  const days = opts.days !== undefined ? Number(opts.days) : 30;
  const ledger = collectUsageLedger({
    workspace: process.cwd(),
    allWorkspaces: Boolean(opts.all),
    days: Number.isFinite(days) && days >= 0 ? days : 30,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(ledger, null, 2) + '\n');
    return;
  }
  const winLabel = ledger.window_days ? `last ${ledger.window_days}d` : 'all time';
  process.stdout.write(`braid usage (${ledger.scope}, ${winLabel})\n\n`);
  const t = ledger.totals;
  const costStr = t.cost_usd > 0 ? `  cost=$${t.cost_usd.toFixed(4)}` : '';
  const inStr = t.input_tokens.toLocaleString();
  const outStr = t.output_tokens.toLocaleString();
  const cacheStr = t.cached_tokens.toLocaleString();
  process.stdout.write(
    `  total    jobs=${t.jobs}  in=${inStr}  out=${outStr}  cache=${cacheStr}${costStr}\n`
  );
  for (const [target, b] of Object.entries(ledger.by_target)) {
    const c = b.cost_usd > 0 ? `  cost=$${b.cost_usd.toFixed(4)}` : '';
    process.stdout.write(
      `  ${target.padEnd(8)} jobs=${b.jobs}  in=${b.input_tokens.toLocaleString()}  ` +
        `out=${b.output_tokens.toLocaleString()}  cache=${b.cached_tokens.toLocaleString()}${c}\n`
    );
  }
}
