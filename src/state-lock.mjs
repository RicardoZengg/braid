import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { publishConfigDraft } from './config-patch.mjs';
import { invokeNativeStateOp, resolveCoreBackend } from './native-core.mjs';

const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);

const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];
const CONTENDED = ['EEXIST', 'ENOTEMPTY', ...TRANSIENT];
const READDIR_SAFE = ['ENOENT', 'ENOTDIR', ...TRANSIENT];
const REAP_SAFE = ['ENOENT', ...CONTENDED];
const nativeLocks = new Set();

/** Atomic replace that survives Windows sharing violations. */
export function replaceFile(tmp, file) {
  // These callers prepare their complete draft under a named lock. Publish it
  // without reacquiring the lock or replaying validation/backup side effects.
  if (nativeLocks.size) {
    const target = path.resolve(file);
    const dir = path.dirname(target);
    let saved;
    if (path.basename(target) === 'config.json' && nativeLocks.has(`${target}.lock`)) {
      saved = publishConfigDraft(dir, readTextRetry(tmp));
    } else if (
      path.basename(target) === 'session-notes.json' &&
      nativeLocks.has(path.join(dir, 'session-notes.lock'))
    ) {
      saved = invokeNativeStateOp('session_note_set', {
        dir,
        prepared: JSON.parse(readTextRetry(tmp)),
      });
    } else if (nativeLocks.has(`${target}.lock`)) {
      saved = invokeNativeStateOp('atomic_write', { file: target, data: readTextRetry(tmp) });
    }
    if (saved) {
      try {
        fs.unlinkSync(tmp);
      } catch {} // already published; never signal a retry
      return;
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

/** Read a file that a concurrent writer may be replacing right now. */
export function readTextRetry(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

/** Check file existence while retrying transient Windows sharing violations. */
export function fileExistsRetry(file) {
  if (!file) return false;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.statSync(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      if (!TRANSIENT.includes(error.code) || attempt >= 50) throw error;
      pause();
    }
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function inspectAndReapStaleLock(lock) {
  let entries = [];
  let readErr = null;
  try {
    entries = fs.readdirSync(lock);
  } catch (error) {
    if (!READDIR_SAFE.includes(error.code)) throw error;
    if (error.code !== 'ENOENT') readErr = error;
  }
  if (!readErr && entries.length === 0) {
    // Windows 并发释放时 unlink 后 rmdir 若遇 EBUSY 会遗留空锁目录，活锁总是先建标记再 rename，清理空目录安全。
    try {
      fs.rmdirSync(lock);
    } catch (error) {
      if (!REAP_SAFE.includes(error.code)) throw error;
    }
  } else if (entries.length === 1) {
    const match = /^owner-(\d+)-[a-f0-9-]+$/.exec(entries[0]);
    const holderPid = match ? Number(match[1]) : 0;
    if (holderPid > 1 && !alive(holderPid)) {
      try {
        fs.unlinkSync(path.join(lock, entries[0]));
        fs.rmdirSync(lock);
      } catch (error) {
        if (!REAP_SAFE.includes(error.code)) throw error;
      }
    }
  }
  return readErr;
}

function releaseAcquiredLock(lock, owner) {
  const marker = path.join(lock, owner);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.unlinkSync(marker);
      break;
    } catch (error) {
      if (error.code === 'ENOENT') break;
      if (TRANSIENT.includes(error.code) && attempt < 4) {
        pause();
        continue;
      }
      if (TRANSIENT.includes(error.code) && !fs.existsSync(marker)) break;
      throw error;
    }
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmdirSync(lock);
      return;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTEMPTY') return;
      if (TRANSIENT.includes(error.code) && attempt < 4) {
        pause();
        continue;
      }
      if (!REAP_SAFE.includes(error.code)) throw error;
      return;
    }
  }
}

let lockDepth = 0;
export const stateLockHeld = () => lockDepth > 0;
export const nativeStateLockHeld = (dir) => nativeLocks.has(path.resolve(dir, 'state.lock'));

// State and policy transactions share the P4 guard. Arbitrary callers of the
// low-level lock primitive can still use the portable directory protocol.
export function withStoreLock(lock, change) {
  const file = path.resolve(lock);
  const options = { mode: resolveCoreBackend(), nodePath: process.env.BRAID_RUST_NODE_PATH };
  const result = invokeNativeStateOp('lock_acquire', { path: file }, options);
  if (!result) return withDirectoryLock(lock, change);
  if (result.timeout)
    throw new Error(
      `Timed out acquiring braid state lock: ${lock}. ` +
        'If no braid process is running, inspect and remove the stale lock.'
    );
  nativeLocks.add(file);
  lockDepth++;
  try {
    return change();
  } finally {
    lockDepth--;
    nativeLocks.delete(file);
    invokeNativeStateOp('lock_release', { path: file }, { ...options, mode: 'rust' });
  }
}

/** Publish a nonempty lock directory atomically and reap dead holders safely. */
export function withStateLock(lock, change) {
  return lock.endsWith('.json.lock') || path.basename(lock) === 'session-notes.lock'
    ? withStoreLock(lock, change)
    : withDirectoryLock(lock, change);
}

function withDirectoryLock(lock, change) {
  const owner = `owner-${process.pid}-${randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  fs.mkdirSync(candidate);
  fs.writeFileSync(path.join(candidate, owner), '');
  const start = Date.now();
  let acquired = false;
  let lastError;
  let primaryError = null;
  try {
    for (;;) {
      try {
        fs.renameSync(candidate, lock);
        acquired = true;
        break;
      } catch (error) {
        if (!CONTENDED.includes(error.code)) throw error;
        lastError = error;
      }
      const reapErr = inspectAndReapStaleLock(lock);
      if (reapErr) lastError = reapErr;
      if (Date.now() - start > 10000) {
        const detail = lastError?.code ? ` (last error: ${lastError.code})` : '';
        throw new Error(
          `Timed out acquiring braid state lock${detail}: ${lock}. ` +
            'If no braid process is running, inspect and remove the stale lock.'
        );
      }
      pause();
    }
    lockDepth++;
    try {
      return change();
    } finally {
      lockDepth--;
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (acquired) {
      try {
        releaseAcquiredLock(lock, owner);
      } catch (cleanupErr) {
        if (!primaryError) {
          process.stderr.write(
            `braid warning: failed releasing state lock ${lock}: ${cleanupErr.message}\n`
          );
        }
      }
    } else {
      fs.rmSync(candidate, { recursive: true, force: true });
    }
  }
}
