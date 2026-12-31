//! Only a failed attempt for the current execution and destination may be retried.

use super::{list, text};
use crate::{Args, CliResult, config, locate, new_id, paths, redact, timestamp, trajectory};
use braid_core::{
    dispatch::{CallbackRequest, CallbackResult, Scope, dispatch_callback},
    lock,
    reader::state,
    worker::{Ask, Stop, run_ask},
};
use braid_runtime::delivery::http_agent;
use serde_json::{Value, json};
use std::{env, io, time::Duration};

// shell_spec (including its Windows .cmd quoting and cleanup guard) is crate-private.
#[allow(dead_code)]
#[path = "../../../../braid-runtime/src/win_shell.rs"]
mod win_shell;

const NOT_RETRYABLE: &str =
    "Only a failed channel configured for the current execution can be retried.";

fn command(req: &CallbackRequest<'_>, detail: &mut Option<String>) -> io::Result<CallbackResult> {
    let (mut spec, _guard) = win_shell::shell_spec(req.target, &env::temp_dir())?;
    for (name, key) in [
        ("BRAID_CALLBACK_EVENT", "event"),
        ("BRAID_JOB_ID", "job_id"),
        ("BRAID_JOB_STATUS", "status"),
        ("BRAID_JOB_TARGET", "target"),
    ] {
        spec.env_overrides
            .insert(name.into(), text(&req.payload[key]).into());
    }
    let captured = run_ask(Ask {
        spec,
        readonly: true,
        input: Some(format!("{}\n", req.payload).into_bytes()),
        timeout: Some(&format!("{}ms", req.timeout_ms)),
    })?;
    let exec = captured.execution;
    if exec.stop.is_none()
        && exec.cleanup.confirmed
        && let Some(code) = exec.exit_code
    {
        if code != 0 {
            let stderr = redact(String::from_utf8_lossy(&captured.stderr).trim());
            if !stderr.is_empty() {
                *detail = Some(
                    String::from_utf8_lossy(&stderr.as_bytes()[..512.min(stderr.len())])
                        .trim()
                        .to_owned(),
                );
            }
        }
        return Ok(CallbackResult::Exit(code));
    }
    *detail = Some(
        if exec.stop == Some(Stop::HardTimeout) {
            "timeout"
        } else {
            "command_failed"
        }
        .into(),
    );
    Ok(CallbackResult::Unknown)
}

fn send(req: &CallbackRequest<'_>, detail: &mut Option<String>) -> CallbackResult {
    if req.kind == "command" {
        return command(req, detail).unwrap_or_else(|error| {
            *detail = Some(redact(&error.to_string()));
            CallbackResult::NotStarted
        });
    }
    let agent = http_agent(Duration::from_millis(req.timeout_ms));
    let mut post = agent
        .post(req.target)
        .header("Content-Type", "application/json")
        .header("User-Agent", "braid-callback");
    if let Some(key) = &req.idempotency_key {
        post = post.header("Idempotency-Key", key.as_str());
    }
    match post.send(req.payload.to_string().as_bytes()) {
        Ok(response) => CallbackResult::Http(response.status().as_u16()),
        Err(_) => {
            // Never put the webhook URL (possibly containing secrets) in the receipt.
            *detail = Some("fetch_failed".into());
            CallbackResult::Unknown
        }
    }
}

pub(super) fn run(a: &Args) -> CliResult {
    let usage = "Usage: braid callback retry <job-id> <webhook|command> [--config <path>]";
    let [action, id, kind] = a.pos.as_slice() else {
        return Err(usage.into());
    };
    if action != "retry" || !matches!(kind.as_str(), "webhook" | "command") {
        return Err(usage.into());
    }
    let found = locate(a, Some(id))?;
    let job = &found.job;
    let previous = list(&job["callback_receipts"])
        .iter()
        .find(|r| {
            r["kind"] == kind.as_str()
                && r["execution_seq"].as_u64().unwrap_or(1)
                    == job["workflow"]["execution_seq"].as_u64().unwrap_or(1)
        })
        .ok_or("No delivery record for the selected channel.")?;
    if previous["status"] == "unknown" || previous["outcome_unknown"] == true {
        return Err(
            "Delivery outcome unknown. Verify with the receiver before taking further action."
                .into(),
        );
    }
    let attempt = previous["attempt_id"].as_str().ok_or(NOT_RETRYABLE)?;
    let mut scope = Scope::new(&paths(a).home, &found.root, &timestamp(), json!({}))?;
    scope.config = config(a, &found.root)?;
    let mut detail = None;
    let mut receipt = dispatch_callback(
        &scope,
        job,
        kind,
        &new_id(),
        Some(attempt),
        text(&job["callback_summary"]),
        |req| send(req, &mut detail),
    )
    .map_err(|_| NOT_RETRYABLE)?;
    if let Some(message) = detail {
        let expected = receipt.clone();
        receipt["error"] = message.into();
        if kind == "command" && receipt.get("exit_code").is_none() {
            receipt["exit_code"] = Value::Null;
        }
        // Diagnostics are best-effort, and must not overwrite a later retry or resume.
        let _ =
            lock::update_trajectory_state(&trajectory(&found.root)?, Default::default(), |state| {
                let current = state["jobs"]
                    .as_array_mut()
                    .and_then(|jobs| jobs.iter_mut().find(|row| state::same_worker(row, job)));
                let row = current
                    .and_then(|j| j["callback_receipts"].as_array_mut())
                    .and_then(|rows| rows.iter_mut().find(|r| **r == expected));
                Ok(row.map(|row| *row = receipt.clone()))
            });
    }
    let failed = receipt["status"] != "delivered";
    if failed {
        eprintln!(
            "[braid] {kind} callback failed: {}",
            receipt["error"].as_str().unwrap_or("unknown")
        );
    }
    println!("{receipt}");
    Ok(i32::from(failed))
}
