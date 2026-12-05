import { die } from '../cli-args.mjs';
import { repoRoot } from '../job-store.mjs';
import { cleanupManagedWorktree, listManagedWorktrees } from '../worktree.mjs';

export async function cmdWorktree(opts) {
  const action = String(opts._[0] || 'list')
    .trim()
    .toLowerCase();
  const root = repoRoot(process.cwd());

  if (action === 'list') {
    const res = listManagedWorktrees(root);
    if (opts.json) {
      process.stdout.write(JSON.stringify(res) + '\n');
      return;
    }
    if (res.worktrees.length === 0) {
      process.stdout.write('No managed braid worktrees for this repository.\n');
      return;
    }
    for (const wt of res.worktrees) {
      const state = !wt.exists ? 'missing' : wt.dirty ? `dirty(${wt.dirty_count})` : 'clean';
      const line = `  ${wt.name.padEnd(24)} ${state.padEnd(12)} ${wt.branch}  ${wt.path}\n`;
      process.stdout.write(line);
    }
    return;
  }

  if (action === 'cleanup' || action === 'remove' || action === 'rm') {
    const target = opts._[1] || opts.id || '';
    if (!target) die('`worktree cleanup` requires `<name|path>`');
    const res = cleanupManagedWorktree(root, target, { force: Boolean(opts.force) });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) die(res.error || 'Worktree cleanup failed');
    process.stdout.write(
      `Removed worktree ${res.name} (${res.path})` +
        (res.branch_deleted ? ` and deleted branch ${res.branch}` : '') +
        '.\n'
    );
    return;
  }

  die(`unknown worktree subcommand "${action}" (expected list|cleanup)`);
}
