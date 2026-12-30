//! Read-only P3 projections over trusted, fixed facts. No implicit process, clock or file reads.
mod activity;
mod bound;
mod context;
mod decision;
mod diagnostics;
mod observe;
mod recovery;
mod redaction;
mod routing;
mod signal;
mod status;
mod time;

pub use activity::replay_activity;
pub use bound::bound_snapshot;
pub use context::context_window;
pub use decision::{parse_decision_block, pending_decision};
pub use diagnostics::{diagnostic_packet, failure_certainty, recovery_hint};
pub use observe::{observe, observe_json};
pub use recovery::recovery_evidence;
pub use routing::evaluate_route;
use serde_json::Value;
pub use signal::{classify_stall_signal, progress_health, stall_threshold_ms, wait_early_exit};
pub use status::{callback_retry_reason, has_current_result, inspect_job, job_status};

fn merge(out: &mut Value, fields: &Value) {
    if let (Some(dest), Some(src)) = (out.as_object_mut(), fields.as_object()) {
        dest.extend(src.clone());
    }
}

fn copy_fields(out: &mut Value, from: &Value, keys: &[&str]) {
    for &key in keys {
        if let Some(v) = from.get(key) {
            out[key] = v.clone();
        }
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn nonempty(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn utf16_prefix(s: &str, mut n: usize) -> &str {
    for (i, c) in s.char_indices() {
        if c.len_utf16() > n {
            return &s[..i];
        }
        n -= c.len_utf16();
    }
    s
}
