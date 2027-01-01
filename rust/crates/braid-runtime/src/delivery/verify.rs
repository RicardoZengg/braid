use super::redact;
use crate::{targets, win_shell::shell_spec, worker};
use braid_core::worker::{Ask, Stop, run_ask};
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

fn tail(s: &str, bytes: usize) -> &str {
    &s[s.ceil_char_boundary(s.len().saturating_sub(bytes))..]
}

/// Standalone verification. Detached workers use `braid_core::worker::Verify`
/// directly, so verification and workspace evidence are published together.
#[must_use]
pub fn run_workspace_verification(command: &str, cwd: &Path, timeout: Duration) -> Option<Value> {
    let command = command.trim();
    if command.is_empty() {
        return None;
    }
    let started = Instant::now();
    let mut result = json!({
        "command": redact(command), "ok": false, "exit_code": -1, "timed_out": false,
    });
    let captured = shell_spec(command, cwd).and_then(|(spec, _guard)| {
        let timeout = format!("{}ms", timeout.as_millis().max(1));
        run_ask(Ask {
            spec,
            readonly: true,
            input: None,
            timeout: Some(&timeout),
        })
    });
    let output = match captured {
        Ok(out) => {
            const LIMIT: usize = 4 * 1024 * 1024;
            let exec = out.execution;
            let timed_out = exec.stop == Some(Stop::HardTimeout);
            let overflow = out.stdout.len() > LIMIT || out.stderr.len() > LIMIT;
            let code = if timed_out {
                124
            } else if overflow {
                1
            } else {
                exec.exit_code.unwrap_or(1)
            };
            result["timed_out"] = timed_out.into();
            result["exit_code"] = code.into();
            result["ok"] = (code == 0 && exec.stop.is_none() && exec.cleanup.confirmed).into();
            format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout[..out.stdout.len().min(LIMIT)]),
                String::from_utf8_lossy(&out.stderr[..out.stderr.len().min(LIMIT)])
            )
        }
        Err(e) => e.to_string(),
    };
    let head = targets::resolve_git_binary()
        .and_then(|git| worker::git_output(&git, cwd, &["rev-parse", "--verify", "HEAD"]));
    result["git_head"] = json!(head);
    // Core's SHA-1 dirty-file snapshot is private to run_worker. Do not claim
    // freshness using a non-equivalent digest (e.g. git hash-object).
    result["status_fingerprint"] = Value::Null;
    result["duration_ms"] = (started.elapsed().as_millis() as u64).into();
    result["verified_at"] = worker::timestamp().into();
    result["stdout_tail"] = tail(&redact(output.trim()), 4096).into();
    Some(result)
}

#[must_use]
pub fn format_verification_footer(verification: &Value) -> String {
    if !verification.is_object() {
        return String::new();
    }
    let ok = verification["ok"] == true;
    let status = if ok {
        "PASS".to_owned()
    } else if verification["timed_out"] == true {
        "TIMEOUT".to_owned()
    } else {
        format!("FAIL (exit {})", verification["exit_code"])
    };
    let seconds = verification["duration_ms"].as_f64().unwrap_or_default() / 1000.;
    let command = verification["command"].as_str().unwrap_or_default();
    let mut footer = format!("\n---\n[braid verification: {status} in {seconds:.1}s] `{command}`");
    if !ok
        && let Some(output) = verification["stdout_tail"]
            .as_str()
            .filter(|s| !s.is_empty())
    {
        footer.push_str("\n```text\n");
        footer.push_str(tail(output, 1200));
        footer.push_str("\n```");
    }
    footer
}
