//! Target binary discovery, pinned targets, and cross-platform spawn command construction.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Platform-normalized command ready to pass to `braid_core::process::SpawnSpec`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnCommand {
    pub cmd: String,
    pub args: Vec<String>,
    pub windows_verbatim_arguments: bool,
}

/// Check whether `path` is a runnable file (or a JS script when `allow_node_script` is true).
#[must_use]
pub fn is_executable_file(path: &Path, allow_node_script: bool) -> bool {
    let _ = (path, allow_node_script);
    false
}

/// Resolve the binary path for one of the five supported target harnesses.
#[must_use]
pub fn resolve_target_binary(target_id: &str) -> Option<String> {
    let _ = target_id;
    None
}

/// Resolve a `git` executable on PATH (used by `braid_core::worker::Delivery`).
#[must_use]
pub fn resolve_git_binary() -> Option<PathBuf> {
    None
}

/// Translate a target binary + args into a spawnable command (unwrapping `.js`/`.cmd` shims).
#[must_use]
pub fn build_spawn_command(
    binary: &str,
    args: &[String],
    platform: &str,
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> SpawnCommand {
    let _ = (platform, env, cwd);
    SpawnCommand {
        cmd: binary.to_owned(),
        args: args.to_vec(),
        windows_verbatim_arguments: false,
    }
}
