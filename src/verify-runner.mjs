import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { captureGitBaseline } from './flow/git-delta.mjs';
import { excerpt } from './observation.mjs';
import { buildDelegationShellEnv, resolveShellOption } from './win-shell.mjs';

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_OUTPUT_BYTES = 4096;

export function captureWorkspaceFingerprint(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { git_head: null, status_fingerprint: null };
  try {
    const base = captureGitBaseline(cwd);
    const hash = createHash('sha1');
    hash.update(String(base.head || 'no-head'));
    if (base.statusMap instanceof Map) {
      const entries = [...base.statusMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [file, info] of entries) {
        const st = typeof info === 'string' ? info : info?.status || '';
        const sig = typeof info === 'object' ? info?.sig || '' : '';
        hash.update(`\0${file}:${st}:${sig}`);
      }
    }
    return {
      git_head: base.head || null,
      status_fingerprint: hash.digest('hex').slice(0, 16),
    };
  } catch {
    return { git_head: null, status_fingerprint: null };
  }
}

export function runWorkspaceVerification({
  command,
  cwd,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
} = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return null;
  const started = Date.now();
  let res;
  try {
    res = spawnSync(cmd, {
      cwd,
      shell: resolveShellOption(),
      env: buildDelegationShellEnv(process.env),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    const fp = captureWorkspaceFingerprint(cwd);
    return {
      command: cmd,
      exit_code: -1,
      ok: false,
      timed_out: false,
      duration_ms: Date.now() - started,
      verified_at: new Date().toISOString(),
      ...fp,
      stdout_tail: excerpt(String(err?.message || err), MAX_VERIFY_OUTPUT_BYTES, true).text,
    };
  }

  const timedOut = res.error?.code === 'ETIMEDOUT';
  const exitCode = timedOut ? 124 : (res.status ?? 1);
  const combined = [res.stdout || '', res.stderr || ''].filter(Boolean).join('\n').trim();
  const fp = captureWorkspaceFingerprint(cwd);
  return {
    command: cmd,
    exit_code: exitCode,
    ok: exitCode === 0 && !timedOut && !res.error,
    timed_out: Boolean(timedOut),
    duration_ms: Date.now() - started,
    verified_at: new Date().toISOString(),
    ...fp,
    stdout_tail: excerpt(combined, MAX_VERIFY_OUTPUT_BYTES, true).text,
  };
}

// 兼容缺少退出码的旧记录，但超时、非零退出或非布尔 ok 不能当作通过。
export function verificationResult(v) {
  if (v?.ok === false || v?.timed_out || (v?.exit_code != null && Number(v.exit_code) !== 0))
    return false;
  return v?.ok === true ? true : null;
}

// `memo` dedupes probes inside one board-detail build. A TTL cache would be
// wrong here: an unstaged edit changes the fingerprint without touching .git/index.
export function computeVerificationFreshness(verification, cwd, memo = null) {
  if (!verification || !verification.verified_at) return null;
  if (!Number.isFinite(Date.parse(verification.verified_at))) return 'unknown';
  if (!verification.status_fingerprint && !verification.git_head) return 'unknown';
  if (!cwd || !fs.existsSync(cwd)) return 'unknown';
  const live = memo?.has(cwd) ? memo.get(cwd) : captureWorkspaceFingerprint(cwd);
  if (memo && !memo.has(cwd)) memo.set(cwd, live);
  if (!live.status_fingerprint && !live.git_head) return 'unknown';
  if (
    (verification.git_head && live.git_head !== verification.git_head) ||
    (verification.status_fingerprint && live.status_fingerprint !== verification.status_fingerprint)
  ) {
    return 'stale';
  }
  return 'current';
}

export function formatVerificationFooter(v) {
  if (!v) return '';
  const status = v.ok ? 'PASS' : v.timed_out ? 'TIMEOUT' : `FAIL (exit ${v.exit_code})`;
  const dur = `${(Number(v.duration_ms || 0) / 1000).toFixed(1)}s`;
  const lines = ['', '---', `[braid verification: ${status} in ${dur}] \`${v.command}\``];
  if (!v.ok && v.stdout_tail) {
    lines.push('```text', excerpt(v.stdout_tail, 1200, true).text, '```');
  }
  return lines.join('\n');
}
