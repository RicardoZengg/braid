//! Directory transactions interoperable with `src/state-lock.mjs`.

mod atomic;
mod reap;

pub use atomic::{read_modify_write_json, update_trajectory_state, write_atomic};

use std::fs;
use std::hash::{BuildHasher, RandomState};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use std::{process, thread};

const POLL: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug)]
pub struct LockOptions {
    pub timeout: Duration,
}

impl Default for LockOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(10),
        }
    }
}

// Randomly seeded hashes plus a process-local sequence, formatted as a v4 UUID.
fn token() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    let seed = RandomState::new();
    let a = seed.hash_one((seq, 0));
    let b = seed.hash_one((seq, 1));
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 0xffff,
        a & 0xfff,
        (b >> 48) & 0x3fff | 0x8000,
        b & 0xffff_ffff_ffff
    )
}

fn transient(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    ) || (cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33)))
}

fn contended(err: &io::Error) -> bool {
    transient(err)
        || matches!(
            err.kind(),
            ErrorKind::AlreadyExists | ErrorKind::DirectoryNotEmpty
        )
}

fn retry<T>(
    retries: u32,
    mut delay: Duration,
    mut op: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    for _ in 0..retries {
        match op() {
            Err(err) if transient(&err) => {
                thread::sleep(delay);
                delay = (delay * 2).min(POLL);
            }
            result => return result,
        }
    }
    op()
}

/// Owns only the exact marker this acquisition published. Not reentrant.
#[derive(Debug)]
#[must_use = "dropping the guard releases the lock"]
pub struct LockGuard {
    dir: PathBuf,
    owner: String,
}

impl LockGuard {
    fn release(&self) -> io::Result<()> {
        let marker = self.dir.join(&self.owner);
        match retry(4, POLL, || fs::remove_file(&marker)) {
            Ok(()) => (),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        // A successor may already have published a nonempty directory here.
        match retry(4, POLL, || fs::remove_dir(&self.dir)) {
            Err(e) if e.kind() == ErrorKind::NotFound || contended(&e) => Ok(()),
            result => result,
        }
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        if let Err(err) = self.release() {
            // A cleanup error must not turn an applied write into a retryable failure.
            let _ = writeln!(
                io::stderr(),
                "braid warning: failed releasing {}: {err}",
                self.dir.display()
            );
        }
    }
}

/// Per-trajectory lock for both workspace and historical state.json updates.
pub fn state_lock_path(trajectory: &Path) -> PathBuf {
    trajectory.join("state.lock")
}

/// Config, routing, caches and indexes append `.lock` to the entire file name.
pub fn named_lock_path(file: &Path) -> PathBuf {
    file.with_added_extension("lock")
}

/// Publish a pre-populated sibling directory. The parent must already exist.
pub fn acquire_lock(lock: &Path, options: LockOptions) -> io::Result<LockGuard> {
    let lock = std::path::absolute(lock)?;
    let owner = format!("owner-{}-{}", process::id(), token());
    let dir = lock.with_added_extension(&owner);
    fs::create_dir(&dir)?;
    let mut guard = LockGuard { dir, owner };
    fs::File::create_new(guard.dir.join(&guard.owner))?;
    let start = Instant::now();
    loop {
        let err = match fs::rename(&guard.dir, &lock) {
            Ok(()) => {
                guard.dir = lock;
                return Ok(guard);
            }
            Err(e) if contended(&e) => e,
            Err(e) => return Err(e),
        };
        let remaining = options.timeout.saturating_sub(start.elapsed());
        let err = match reap::inspect(&lock, remaining) {
            Ok(()) => err,
            Err(e) if e.kind() == ErrorKind::NotFound => err,
            Err(e) if e.kind() == ErrorKind::NotADirectory || contended(&e) => e,
            Err(e) => return Err(e),
        };
        if start.elapsed() >= options.timeout {
            return Err(io::Error::new(
                ErrorKind::TimedOut,
                format!(
                    "Timed out acquiring braid state lock (last error: {err}): {}",
                    lock.display()
                ),
            ));
        }
        thread::sleep(POLL.min(options.timeout.saturating_sub(start.elapsed())));
    }
}

/// Run one synchronous critical section. Do not wait on external work in `change`.
pub fn with_lock<T>(
    lock: &Path,
    options: LockOptions,
    change: impl FnOnce() -> io::Result<T>,
) -> io::Result<T> {
    let _guard = acquire_lock(lock, options)?;
    change()
}
