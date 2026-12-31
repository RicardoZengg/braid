//! Host-independent flow decisions. JS owns module evaluation and handles, not admission.
use serde_json::{Value, json};
use std::hash::{BuildHasher, RandomState};

pub mod approval;
pub mod checkpoint;
pub mod functional;
pub mod loader;
pub mod retry;
mod runner;
mod scheduler;
pub mod schema;
pub mod staged;
pub mod status;
pub mod trace;

// The same private wire helpers as P5 dispatch; keep one implementation on disk.
#[allow(clippy::duplicate_mod)]
#[path = "../store/digest.rs"]
mod digest;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../store/order.rs"]
mod order;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../observation/redaction.rs"]
mod redaction;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../observation/time.rs"]
mod time;

pub type FlowResult<T> = Result<T, &'static str>;
fn check(ok: bool, code: &'static str) -> FlowResult<()> {
    ok.then_some(()).ok_or(code)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn present(v: &Value) -> bool {
    !v.is_null() && v != false && v != "" && v.as_f64() != Some(0.)
}
fn first<'a>(values: &[&'a Value]) -> &'a Value {
    values
        .iter()
        .copied()
        .find(|v| present(v))
        .unwrap_or(&Value::Null)
}
fn key(s: &str) -> FlowResult<&str> {
    let s = s.trim();
    check(
        s.len() <= 48
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
        "invalid_stage_key",
    )?;
    Ok(s)
}
fn target(s: &str) -> FlowResult<String> {
    let id = s.trim().to_ascii_lowercase();
    check(
        matches!(id.as_str(), "codex" | "claude" | "grok" | "dsh" | "agy"),
        "unknown_target",
    )?;
    Ok(id)
}
fn remove(v: &mut Value, fields: &[&str]) {
    if let Some(map) = v.as_object_mut() {
        for f in fields {
            map.remove(*f);
        }
    }
}
fn nonce() -> String {
    let h = RandomState::new();
    format!("{:016x}{:016x}", h.hash_one(0), h.hash_one(1))
}

/// Translate an admitted host action into a P5 plan. Scope is trusted and per dispatch.
pub fn plan_turn(
    scope: &mut crate::dispatch::Scope,
    action: &Value,
    id: &str,
) -> FlowResult<crate::dispatch::Plan> {
    use crate::dispatch;
    let meta = &action["flowMeta"];
    scope.entry = dispatch::Entry::Flow;
    scope.facts["parent"]["id"] = meta["parentJobId"].clone();
    for (k, field) in [
        ("flow_id", "flowId"),
        ("flow_stage", "flowStage"),
        ("flow_role", "flowRole"),
        ("owner_pid", "ownerPid"),
        ("owner_identity", "ownerIdentity"),
        ("workflow_task", "workflowTask"),
    ] {
        scope.facts[k] = meta[field].clone();
    }
    let mut q = action.clone();
    q["to"] = action["target"].clone();
    remove(&mut q, &["explicitConfigPath"]);
    if present(&action["continuedFrom"]) {
        q["id"] = action["continuedFrom"].clone();
        dispatch::continue_job(scope, &q, id)
    } else if present(&action["handedOffFrom"]) {
        q["id"] = action["handedOffFrom"].clone();
        dispatch::dispatch_handoff(scope, &q, id)
    } else {
        dispatch::dispatch_send(scope, &q, id)
    }
    .map_err(|_| "dispatch_denied")
}

fn now() -> String {
    let elapsed = std::time::SystemTime::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default();
    let seconds = elapsed.as_secs();
    let mut days = seconds / 86400;
    let mut year = 1970_u64;
    let feb = loop {
        let leap =
            year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
        let len = if leap { 366 } else { 365 };
        if days < len {
            break if leap { 29 } else { 28 };
        }
        days -= len;
        year += 1;
    };
    let mut month = 1;
    for len in [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
        if days < len {
            break;
        }
        days -= len;
        month += 1;
    }
    format!(
        "{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        days + 1,
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        elapsed.subsec_millis()
    )
}
