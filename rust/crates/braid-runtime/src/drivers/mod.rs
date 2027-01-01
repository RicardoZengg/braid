//! Five-driver command invocation encoding and target-specific protocol helpers.

use braid_core::reader::policy::{self, EffectiveConfig};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

mod agy;
mod claude;
mod codex;
mod dsh;
mod dsh_protocol;
mod grok;
mod output;

pub use dsh_protocol::{try_resolve_dsh_session_isolation, write_dsh_model_patch_file};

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

impl InvocationRequest {
    fn ask(&self) -> bool {
        self.kind == InvocationKind::Ask
    }

    fn read_only(&self) -> bool {
        self.ask() || self.readonly
    }

    fn restricted(&self) -> bool {
        self.permissions == "restricted"
    }

    fn resume(&self) -> Option<&str> {
        self.conversation_id
            .as_deref()
            .filter(|s| !self.ask() && !s.is_empty())
    }

    fn model(&self) -> Option<&str> {
        self.model.as_deref().filter(|s| !s.is_empty())
    }

    fn effort(&self) -> Option<&str> {
        self.effort.as_deref().filter(|s| !s.is_empty())
    }

    fn invocation(&self, args: Vec<&str>) -> Invocation {
        Invocation {
            args: args.into_iter().map(str::to_owned).collect(),
            stdin_text: Some(self.prompt.clone()),
            cwd: Some(self.workspace.clone()),
            cleanup_files: vec![],
        }
    }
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

fn unknown_target(id: &str) -> String {
    if id.is_empty() {
        return "missing target harness: pass `--to <agy|codex|claude|dsh|grok>`".into();
    }
    format!(
        "unknown target \"{id}\" (active targets: {})",
        TARGET_IDS.join(", ")
    )
}

// The JS driver accepts both sparse config and a merged config carrying hidden
// provenance. Accept serialized EffectiveConfig too, to retain that distinction.
fn model_config(id: &str, input: &Value) -> EffectiveConfig {
    let builtin = &policy::registry()["builtin"];
    let layer = input.get("config").unwrap_or(input);
    let mut config = json!({});
    let mut overrides = input.get("overrides").cloned().unwrap_or_else(|| json!({}));
    for group in ["defaults", "mappings"] {
        config[group][id] = builtin[group][id].clone();
        if let Some(values) = layer[group][id].as_object() {
            for (key, value) in values {
                if id == "agy" && input.get("overrides").is_none() && layer != builtin {
                    overrides[format!("{group}.{id}.{key}")] = true.into();
                }
                config[group][id][key] = value.clone();
            }
        }
    }
    EffectiveConfig {
        config,
        overrides,
        loaded_files: vec![],
        sources: vec![],
        provenance: vec![],
        raw_layers: vec![],
        routing_layers: None,
        routing_layers_json: None,
        global_routing_ui: None,
        global_routing_ui_json: None,
    }
}

/// Resolve model and reasoning effort once, before encoding the invocation. `None`
/// in the resulting pair means inherit the native CLI setting (JS `null`).
pub fn resolve_model_and_effort(
    target_id: &str,
    kind: InvocationKind,
    model: Option<&str>,
    effort: Option<&str>,
    config: &Value,
) -> Result<(Option<String>, Option<String>), String> {
    if !is_valid_target(target_id) {
        return Err(unknown_target(target_id));
    }
    let cfg = model_config(target_id, config);
    let kind = if kind == InvocationKind::Ask {
        "ask"
    } else {
        "send"
    };
    let request = json!({"kind":kind,"model":model,"effort":effort});
    let resolved = policy::resolve_model(&cfg, target_id, &request).map_err(|_| {
        let key = if kind == "ask" { "askEffort" } else { "effort" };
        let raw = effort
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.config["defaults"][target_id][key].as_str())
            .unwrap_or_default();
        let expected = match target_id {
            "dsh" => "off|low|medium|high|xhigh|max",
            "grok" => "none|minimal|low|medium|high|xhigh|max",
            "codex" => "none|minimal|low|medium|high|xhigh",
            "claude" => "low|medium|high|xhigh|max",
            _ => {
                let base = model
                    .or_else(|| cfg.config["defaults"]["agy"]["model"].as_str())
                    .unwrap_or_default();
                if policy::efforts_for_target("agy", base)[3] == "xhigh" {
                    "low|medium|high|xhigh"
                } else {
                    "low|medium|high"
                }
            }
        };
        format!("invalid --effort \"{raw}\" for {target_id} (expected {expected})")
    })?;
    Ok((
        resolved["model"].as_str().map(str::to_owned),
        resolved["effort"].as_str().map(str::to_owned),
    ))
}

/// Determine whether a DSH run should isolate its headless session store. For
/// resume use the fallible variant: ambiguous stores must not silently rebind a job.
#[must_use]
pub fn resolve_dsh_session_isolation(
    workspace: &Path,
    conversation_id: Option<&str>,
    isolate_sessions: Option<bool>,
) -> bool {
    try_resolve_dsh_session_isolation(workspace, conversation_id, isolate_sessions).unwrap_or(true)
}

/// Encode the resolved model/effort verbatim. Do not resolve aliases again on resume.
pub fn build_invocation(target_id: &str, req: &InvocationRequest) -> Result<Invocation, String> {
    match target_id {
        "agy" => Ok(agy::build(req)),
        "codex" => Ok(codex::build(req)),
        "claude" => Ok(claude::build(req)),
        "dsh" => dsh::build(req),
        "grok" => Ok(grok::build(req)),
        _ => Err(unknown_target(target_id)),
    }
}

/// Parse stdout/stderr from a foreground `ask` execution. A recognized driver
/// returns target/protocol failures in `AskOutput.error`, never as a partial reply.
pub fn parse_ask_output(
    target_id: &str,
    stdout: &str,
    stderr: &str,
    exit_code: Option<i32>,
) -> Result<AskOutput, String> {
    match target_id {
        "codex" | "dsh" => Ok(output::stream(target_id, stdout, stderr, exit_code)),
        "agy" | "claude" | "grok" => Ok(output::json(target_id, stdout, stderr, exit_code)),
        _ => Err(unknown_target(target_id)),
    }
}
