import fs from 'node:fs';
import path from 'node:path';

function referencedFiles(job) {
  const files = [job.spec_file, job.events_file, job.progress_file, job.result_file, job.log_file];
  if (job.spec_file) {
    files.push(job.spec_file + '.cancel', job.spec_file.replace(/\.spec\.json$/u, '.trace.json'));
  }
  if (job.result_file) files.push(job.result_file + '.status.json');
  for (const task of Object.values(job.workflow?.tasks || {})) files.push(task?.result_ref);
  return files.filter((file) => typeof file === 'string' && file);
}

function flowOwns(name, id) {
  return (
    (name.startsWith(id + '-') && name.endsWith('.roster.json')) ||
    (name.startsWith(id + '.') && name.endsWith('.result.json'))
  );
}

function fileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
}

function pathKey(file) {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

// 仅记录当前轨迹 jobs 目录内的普通文件。重试时文件名相同也要再次核对身份。
export function planArtifactCleanup(dir, removed) {
  const jobsDir = path.join(dir, 'jobs');
  if (!fs.lstatSync(jobsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const plan = new Map();
  let names;
  for (const job of removed) {
    const files = referencedFiles(job);
    if (job.target === 'flow' && job.id) {
      names ??= fs.readdirSync(jobsDir);
      for (const name of names) {
        if (flowOwns(name, job.id)) files.push(path.join(jobsDir, name));
      }
    }
    for (const file of files) {
      if (pathKey(path.dirname(file)) !== pathKey(jobsDir)) continue;
      const identity = fileIdentity(file);
      if (identity) plan.set(pathKey(file), { id: job.id, name: path.basename(file), identity });
    }
  }
  return [...plan.values()];
}

export function cleanJobArtifacts(dir, jobs, plan, dryRun = false) {
  const report = { matched: [], removed: [], failed: [] };
  const jobsDir = path.join(dir, 'jobs');
  const kept = new Set(jobs.flatMap(referencedFiles).map(pathKey));
  const ids = new Set(jobs.map((job) => job.id));
  const flows = jobs.filter((job) => job.target === 'flow');
  for (const item of plan) {
    const { id, name, identity } = item;
    if (!identity || !name || path.basename(name) !== name || ids.has(id)) continue;
    const file = path.join(jobsDir, name);
    if (kept.has(pathKey(file)) || flows.some((job) => flowOwns(name, job.id))) continue;
    try {
      if (!fs.lstatSync(jobsDir, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (fileIdentity(file) !== identity) continue;
      report.matched.push(file);
      if (dryRun) continue;
      fs.unlinkSync(file);
      report.removed.push(file);
    } catch (error) {
      if (error.code !== 'ENOENT') report.failed.push(item);
    }
  }
  return report;
}
