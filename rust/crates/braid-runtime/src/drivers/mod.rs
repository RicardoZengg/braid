//! Five-driver command invocation encoding and target-specific protocol helpers.

use serde_json::Value;
use std::path::{Path, PathBuf};

/// Whether a target invocation is a detached `send` job or foreground `ask`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum InvocationKind {
    #[default]
    Send,
    Ask,
}

/// Parameters for encoding a target CLI invocation.
#[derive(Debug, Clone, Default)]
pub struct InvocationRequest {
    pub kind: InvocationKind,
    pub prompt: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub timeout: Option<String>,
    pub workspace: PathBuf,
    pub readonly: bool,
    pub permissions: String,
    pub conversation_id: Option<String>,
    pub isolate_sessions: Option<bool>,
}

/// Encoded target CLI invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub args: Vec<String>,
    pub stdin_text: Option<String>,
    pub cwd: Option<PathBuf>,
    pub cleanup_files: Vec<PathBuf>,
}

/// Parsed foreground `ask` response from a target CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AskOutput {
    pub response: String,
    pub conversation_id: Option<String>,
    pub error: Option<String>,
    pub stderr_cleaned: String,
}

/// Active target harness IDs.
pub const TARGET_IDS: [&str; 5] = ["agy", "codex", "claude", "dsh", "grok"];

/// Return true if `target_id` is a supported target harness.
#[must_use]
pub fn is_valid_target(target_id: &str) -> bool {
    TARGET_IDS.contains(&target_id)
}

/// Resolve model and reasoning effort for a target harness.
pub fn resolve_model_and_effort(
    target_id: &str,
    kind: InvocationKind,
    model: Option<&str>,
    effort: Option<&str>,
    config: &Value,
) -> Result<(Option<String>, Option<String>), String> {
    let _ = (kind, model, effort, config);
    Err(format!("driver \"{target_id}\" not yet implemented"))
}

/// Determine whether a DSH run should isolate its headless session store.
#[must_use]
pub fn resolve_dsh_session_isolation(
    workspace: &Path,
    conversation_id: Option<&str>,
    isolate_sessions: Option<bool>,
) -> bool {
    let _ = (workspace, conversation_id);
    isolate_sessions.unwrap_or(false)
}

/// Encode command-line arguments and optional stdin payload for a target harness.
pub fn build_invocation(target_id: &str, req: &InvocationRequest) -> Result<Invocation, String> {
    let _ = req;
    Err(format!("driver \"{target_id}\" not yet implemented"))
}

/// Parse stdout/stderr from a foreground `ask` execution.
pub fn parse_ask_output(
    target_id: &str,
    stdout: &str,
    stderr: &str,
    exit_code: Option<i32>,
) -> Result<AskOutput, String> {
    let _ = (stdout, stderr, exit_code);
    Err(format!("driver \"{target_id}\" not yet implemented"))
}
