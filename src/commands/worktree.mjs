import { die } from '../cli-args.mjs';
import { repoRoot } from '../job-store.mjs';
import {
  buildWorktreeDeliverySummary,
  cleanupManagedWorktree,
  listManagedWorktrees,
  preflightManagedWorktree,
} from '../worktree.mjs';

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

  if (action === 'preflight') {
    const target = opts._[1] || opts.id || '';
    if (!target) die('`worktree preflight` requires `<name|path>`');
    const res = preflightManagedWorktree(root, target, { targetRef: opts.target || null });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) die(res.error || 'Worktree preflight failed');
    const dirtyBreak = res.dirty_breakdown || { staged: [], unstaged: [], untracked: [] };
    const lines = [
      `Worktree ${res.name} (${res.branch}) HEAD ${String(res.worktree_head || '-').slice(0, 10)}`,
      `Commit-tree preflight: ${res.status}${res.reason ? ` (${res.reason})` : ''}`,
      `Target: ${res.target_ref || 'unavailable'}${
        res.target_head ? ` (${String(res.target_head).slice(0, 10)})` : ''
      }`,
      `Conflicts: ${res.conflicts.length ? res.conflicts.join(', ') : 'none'}`,
      `Working tree (uncommitted): ${
        res.dirty
          ? `${res.dirty_count} change(s) — staged ${dirtyBreak.staged.length}, ` +
            `unstaged ${dirtyBreak.unstaged.length}, untracked ${dirtyBreak.untracked.length}` +
            (res.dirty_files.length ? `: ${res.dirty_files.slice(0, 8).join(', ')}` : '')
          : 'clean'
      }`,
    ];
    if (res.note) lines.push(`Note: ${res.note}`);
    process.stdout.write(lines.join('\n') + '\n');
    return;
  }

  if (action === 'summary') {
    const target = opts._[1] || opts.id || '';
    if (!target) die('`worktree summary` requires `<name|path>`');
    const res = buildWorktreeDeliverySummary(root, target, {
      targetRef: opts.target || null,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) die(res.error || 'Worktree delivery summary failed');
    process.stdout.write(res.summary + '\n');
    return;
  }

  die(`unknown worktree subcommand "${action}" (expected list|cleanup|preflight|summary)`);
}
