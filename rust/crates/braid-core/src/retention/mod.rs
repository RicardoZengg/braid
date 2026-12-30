//! Lifecycle operations on trusted Braid roots, not arbitrary paths supplied by jobs.
mod artifacts;
pub mod cleanup;
pub mod sync_repair;
mod trajectory;
pub mod worktree;
pub use artifacts::ArtifactReport;
pub use trajectory::TrajectoryReport;

use crate::lock;
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// The platform adapter returns JS bigint lstat tuples for exactly these paths, in order.
/// It runs outside state.lock. Unavailable evidence must be an error, never a guessed ID.
pub type FileIds = fn(&[PathBuf]) -> io::Result<Vec<String>>;

pub struct Engine<'a> {
    home: &'a Path,
    identities: FileIds,
    /// Replaceable by the integrated store's atomic publisher; called under state.lock.
    pub publish: fn(&Path, &[u8]) -> io::Result<()>,
}

fn invalid(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

fn encode(state: &Value) -> io::Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(state)?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn plain_dir(dir: &Path) -> io::Result<()> {
    if !dir.is_absolute() || !fs::symlink_metadata(dir)?.is_dir() {
        return Err(invalid("unsafe_path"));
    }
    Ok(())
}

fn same_path(a: &Path, b: &Path) -> bool {
    let a = fs::canonicalize(a).unwrap_or_else(|_| a.to_owned());
    let b = fs::canonicalize(b).unwrap_or_else(|_| b.to_owned());
    a == b
        || (cfg!(windows)
            && a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase())
}

fn safe_name(name: &str) -> bool {
    !name.is_empty() && !name.contains(['/', '\\', ':', '\0']) && !name.ends_with(['.', ' '])
}

fn load(dir: &Path) -> io::Result<Value> {
    let file = dir.join("state.json");
    if !fs::symlink_metadata(&file)?.is_file() {
        return Err(invalid("unsafe_path"));
    }
    let state: Value =
        serde_json::from_slice(&fs::read(file)?).map_err(|_| invalid("corrupt_state"))?;
    let mut ids = std::collections::HashSet::new();
    if !state["jobs"].as_array().is_some_and(|jobs| {
        jobs.iter()
            .all(|j| !id(j).trim().is_empty() && ids.insert(id(j)))
    }) || (!state["sessions"].is_null() && !state["sessions"].is_object())
        || ["pending_artifacts", "pending_followups", "steer_receipts"]
            .iter()
            .any(|k| !state[k].is_null() && !state[k].is_array())
    {
        return Err(invalid("corrupt_state"));
    }
    Ok(state)
}

impl<'a> Engine<'a> {
    pub fn new(home: &'a Path, identities: FileIds) -> Self {
        Self {
            home,
            identities,
            publish: lock::write_atomic,
        }
    }

    fn dir(&self, name: &str) -> io::Result<PathBuf> {
        if !safe_name(name)
            || name.len() > 161
            || !name.as_bytes()[0].is_ascii_alphanumeric()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err(invalid("invalid_id"));
        }
        let root = self.home.join("trajectories");
        plain_dir(&root)?;
        let dir = root.join(name);
        plain_dir(&dir)?;
        let real = fs::canonicalize(&dir)?;
        if real.parent() != Some(fs::canonicalize(root)?.as_path())
            || !real
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s == name || cfg!(windows) && s.eq_ignore_ascii_case(name))
        {
            return Err(invalid("unsafe_path"));
        }
        Ok(dir)
    }

    fn locked<T>(
        &self,
        name: &str,
        dir: &Path,
        change: impl FnOnce(Value) -> io::Result<T>,
    ) -> io::Result<T> {
        lock::with_lock(
            &lock::state_lock_path(dir),
            lock::LockOptions::default(),
            || {
                self.dir(name)?;
                change(load(dir)?)
            },
        )
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn id(job: &Value) -> &str {
    text(&job["id"])
}

fn caller(job: &Value) -> (String, &str) {
    let root = &job["root_caller"];
    let field = |key: &str, fallback: &str| {
        root[key]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&job[fallback]))
    };
    (
        crate::reader::policy::normalize_host_id(field("host", "caller_host")).unwrap_or_default(),
        field("session_id", "caller_session_id").trim(),
    )
}
