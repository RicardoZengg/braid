//! Pure-Rust read-only host probes (AGY SQLite protobuf, Codex state DB & rollout, DSH titles, deleted-session sync).

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Reference to a caller/root host session extracted from job metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionRef {
    pub host: Option<String>,
    pub session_id: String,
    pub title_snapshot: Option<String>,
}

/// Resolved title and provenance for one host session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedSession {
    pub title: Option<String>,
    pub source: String,
    pub host: Option<String>,
    pub session_id: String,
    pub has_title: bool,
}

/// Result map returned by [`resolve_host_sessions`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedSessions {
    pub by_key: BTreeMap<String, ResolvedSession>,
    pub flat: BTreeMap<String, String>,
}

/// Options for [`resolve_host_sessions`].
#[derive(Debug, Clone, Default)]
pub struct ResolveSessionsOpts {
    pub live_titles: BTreeMap<String, String>,
    pub dsh_home: Option<PathBuf>,
    pub agy_dir: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub fresh: bool,
    pub current_host: Option<String>,
}

/// Read AGY's official session telemetry from its local SQLite conversation DB.
#[must_use]
pub fn read_agy_session_telemetry(
    conversation_id: &str,
    app_data_dir: Option<&Path>,
) -> Option<Value> {
    let _ = (conversation_id, app_data_dir);
    None
}

/// Read Codex CLI official rollout JSONL telemetry for a thread ID.
#[must_use]
pub fn read_codex_rollout_telemetry(thread_id: &str, codex_home: Option<&Path>) -> Option<Value> {
    let _ = (thread_id, codex_home);
    None
}

/// Resolve human-readable titles for host sessions across AGY, Codex, and DSH.
#[must_use]
pub fn resolve_host_sessions(refs: &[SessionRef], opts: &ResolveSessionsOpts) -> ResolvedSessions {
    let _ = (refs, opts);
    ResolvedSessions::default()
}

/// Return true only when Codex state DBs and rollout directories prove `session_id` was deleted.
#[must_use]
pub fn probe_codex_deleted(session_id: &str, codex_home: Option<&Path>) -> bool {
    let _ = (session_id, codex_home);
    false
}

/// Return true only when AGY local LS returns 404 `not_found` for `session_id`.
#[must_use]
pub fn probe_agy_deleted(
    session_id: &str,
    ls_addr: Option<&str>,
    csrf: Option<&str>,
    timeout: Duration,
) -> bool {
    let _ = (session_id, ls_addr, csrf, timeout);
    false
}
