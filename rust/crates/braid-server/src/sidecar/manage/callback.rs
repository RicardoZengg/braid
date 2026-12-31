//! Retry one stored delivery, never replay the successful channels of a mixed callback.
use super::{Control, Reply, Value, fail, home, json, list, state, text};
use braid_core::{
    dispatch::{CallbackRequest, CallbackResult, Scope, dispatch_callback},
    observation::callback_retry_reason,
    reader::policy::{ConfigPaths, load_effective_config},
    worker::{Ask, run_ask},
};
use braid_runtime::delivery::{callbacks::callback_target_fingerprint, http_agent};
use std::{
    env,
    path::Path,
    time::{Duration, SystemTime},
};

// As in braid-cli, the runtime's Windows cmd quoting and cleanup guard are crate-private.
#[allow(dead_code)]
#[path = "../../../../braid-runtime/src/win_shell.rs"]
mod win_shell;

const NOT_RETRYABLE: &str =
    "Only a failed channel configured for the current execution can be retried.";

fn send(req: &CallbackRequest<'_>) -> CallbackResult {
    if req.kind == "webhook" {
        let mut post = http_agent(Duration::from_millis(req.timeout_ms))
            .post(req.target)
            .header("Content-Type", "application/json")
            .header("User-Agent", "braid-callback");
        if let Some(key) = &req.idempotency_key {
            post = post.header("Idempotency-Key", key.as_str());
        }
        return match post.send(req.payload.to_string().as_bytes()) {
            Ok(response) => CallbackResult::Http(response.status().as_u16()),
            // The transport error can contain the complete configured destination URL.
            Err(_) => CallbackResult::Unknown,
        };
    }
    let Ok((mut spec, _guard)) = win_shell::shell_spec(req.target, &env::temp_dir()) else {
        return CallbackResult::NotStarted;
    };
    for key in ["ANTIGRAVITY_SIDECAR_UI_TOKEN", "ANTIGRAVITY_CSRF_TOKEN"] {
        spec.env_overrides
            .retain(|name, _| !name.eq_ignore_ascii_case(key));
        spec.env_remove.push(key.into());
    }
    for (key, field) in [
        ("BRAID_CALLBACK_EVENT", "event"),
        ("BRAID_JOB_ID", "job_id"),
        ("BRAID_JOB_STATUS", "status"),
        ("BRAID_JOB_TARGET", "target"),
    ] {
        spec.env_overrides
            .insert(key.into(), text(&req.payload[field]).into());
    }
    let Ok(output) = run_ask(Ask {
        spec,
        readonly: true,
        input: Some(format!("{}\n", req.payload).into_bytes()),
        timeout: Some(&format!("{}ms", req.timeout_ms)),
    }) else {
        return CallbackResult::NotStarted;
    };
    let execution = output.execution;
    if execution.stop.is_none()
        && execution.cleanup.confirmed
        && let Some(code) = execution.exit_code
    {
        CallbackResult::Exit(code)
    } else {
        CallbackResult::Unknown
    }
}

fn refusal(reason: &str) -> (u16, Value) {
    let (status, message) = match reason {
        "missing_receipt" => (400, "No delivery record for the selected channel."),
        "config_changed" => (
            409,
            "Callback configuration changed. Refresh the delivery evidence before retrying.",
        ),
        "in_flight" => (409, "Callback delivery is already in progress."),
        "outcome_unknown" => (
            409,
            "Delivery outcome unknown. Verify with the receiver before taking further action.",
        ),
        "execution_changed" => (
            409,
            "Callback execution changed. Refresh the delivery evidence.",
        ),
        _ => (400, NOT_RETRYABLE),
    };
    (
        status,
        json!({"ok":false,"error":message,"code":format!("callback_{reason}")}),
    )
}

pub(super) fn retry(ctx: &Control, dir: &Path, job: &Value, mut scope: Scope) -> Reply {
    let p = &ctx.payload;
    let kind = p["kind"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&p["callbackKind"]))
        .trim();
    if !matches!(kind, "webhook" | "command") {
        return Err(fail(400, "kind must be \"webhook\" or \"command\"."));
    }
    let attempt = p["attemptId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut paths = ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        env::var_os("BRAID_HOME").as_deref().map(Path::new),
        env::var_os("BRAID_CONFIG_DIR").as_deref().map(Path::new),
    );
    paths.home = home();
    paths.explicit = env::var_os("BRAID_CONFIG")
        .filter(|p| !p.is_empty())
        .and_then(|p| std::path::absolute(p).ok());
    scope.config = load_effective_config(&paths, Some(&ctx.workspace), false)
        .map_err(|_| refusal("config_changed"))?;
    let cfg = &scope.config.config["callbacks"];
    let target = text(
        &cfg[if kind == "webhook" {
            "webhookUrl"
        } else {
            "command"
        }],
    )
    .trim();
    let fingerprint = (!target.is_empty())
        .then(|| callback_target_fingerprint(kind, target, cfg["webhookIdempotent"] == true));
    let facts = json!({"events":cfg["events"],"fingerprints":{(kind):fingerprint}});
    let mut current = job.clone();
    current["callback_receipts"] = Value::Array(
        list(&job["callback_receipts"])
            .iter()
            .filter(|r| r["execution_seq"] == job["execution_seq"])
            .cloned()
            .collect(),
    );
    if let Some(reason) = callback_retry_reason(&current, &facts, kind, attempt) {
        return Err(refusal(reason));
    }
    let previous = list(&current["callback_receipts"])
        .iter()
        .find(|r| r["kind"] == kind)
        .and_then(|r| r["attempt_id"].as_str())
        .ok_or_else(|| fail(400, NOT_RETRYABLE))?;
    let new_id = format!(
        "retry-{}-{}",
        std::process::id(),
        SystemTime::UNIX_EPOCH
            .elapsed()
            .unwrap_or_default()
            .as_nanos()
    );
    let receipt = dispatch_callback(
        &scope,
        job,
        kind,
        &new_id,
        Some(previous),
        text(&job["callback_summary"]),
        send,
    )
    .map_err(|error| {
        refusal(if error.effect == braid_core::EffectState::Unknown {
            "outcome_unknown"
        } else {
            "execution_changed"
        })
    })?;
    let latest = state::load_state(dir).unwrap_or_default();
    let updated = list(&latest["jobs"])
        .iter()
        .find(|j| state::same_worker(j, job))
        .cloned()
        .unwrap_or_else(|| {
            if let Some(rows) = current["callback_receipts"].as_array_mut()
                && let Some(old) = rows.iter_mut().find(|r| r["kind"] == kind)
            {
                *old = receipt.clone();
            }
            current
        });
    Ok(json!({"ok":true,"receipt":receipt,"job":updated}))
}
