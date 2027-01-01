import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function braidHomeDir() {
  return (
    process.env.BRAID_HOME || process.env.BRAID_CONFIG_DIR || path.join(os.homedir(), '.braid')
  );
}

const roots = new Map();

function findGitToplevelFast(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null;
  const abs = path.resolve(cwd);
  if (!fs.existsSync(abs)) return abs;
  for (let dir = abs; ; dir = path.dirname(dir)) {
    if (path.basename(dir) === '.git') return null;
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return abs;
  }
}

export function repoRoot(cwd = process.cwd()) {
  if (roots.has(cwd)) return roots.get(cwd);
  let root = findGitToplevelFast(cwd);
  if (!root) {
    const { status, stdout } = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    root = status === 0 && stdout.trim() ? path.normalize(stdout.trim()) : path.resolve(cwd);
  }
  roots.set(cwd, root);
  return root;
}

export function workspaceTrajectoryDir(workspaceRoot) {
  let canonical = workspaceRoot || process.cwd();
  try {
    canonical = (fs.realpathSync.native || fs.realpathSync)(canonical);
  } catch {}
  const slug =
    path
      .basename(canonical)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(braidHomeDir(), 'trajectories', `${slug}-${hash}`);
}

export function workspaceStateDir(root = repoRoot()) {
  const dir = workspaceTrajectoryDir(root);
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  return dir;
}
