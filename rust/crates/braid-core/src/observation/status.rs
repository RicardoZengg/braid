use super::{array, copy_fields, merge, nonempty, redaction, text, time::epoch, truthy};
use serde_json::{Value, json};

pub(super) fn terminal(v: &Value) -> bool {
    matches!(
        text(v),
        "done" | "error" | "crashed" | "attention" | "canceled"
    )
}

fn seq(v: &Value) -> Option<u64> {
    if v["execution_seq"].is_null() {
        return Some(1);
    }
    v["execution_seq"]
        .as_u64()
        .filter(|n| (1..=crate::MAX_JS_SAFE_INTEGER).contains(n))
}

pub(super) fn current(job: &Value, artifact: &Value) -> bool {
    artifact.is_object() && seq(artifact).is_some_and(|n| seq(&job["workflow"]) == Some(n))
}

pub(super) fn metadata<'a>(job: &Value, f: &'a Value) -> &'a Value {
    if truthy(&job["result_file"]) && current(job, &f["final"]) {
        &f["final"]
    } else {
        &Value::Null
    }
}

fn exists(job: &Value, f: &Value) -> bool {
    truthy(&job["result_file"]) && f["result_exists"] == true
}

/// Pass the inspected record. Missing `final` means absent; explicit null means unreadable.
pub fn has_current_result(job: &Value, f: &Value) -> bool {
    if !exists(job, f) {
        return false;
    }
    if !truthy(&job["workflow"]) {
        return true;
    }
    if job["status"] == "running" {
        return false;
    }
    let meta = metadata(job, f);
    if !meta.is_null() {
        return terminal(&meta["status"]) && meta["status"] == job["status"];
    }
    seq(&job["workflow"]) == Some(1) && f.get("final").is_none()
}

pub(super) fn gone(check: &Value) -> bool {
    matches!(text(&check["state"]), "exited" | "reused")
}

// A fixed identity probe is preferable to a raw liveness fact. A live PID alone cannot
// establish a match; provider precision ambiguities must be resolved by the probe.
pub(super) fn worker(job: &Value, f: &Value) -> Value {
    if f["worker_check"].is_object() {
        return f["worker_check"].clone();
    }
    let saved = &job["worker_identity"];
    let actual = &f["identity"];
    let (state, reason) = match text(&f["worker"]) {
        _ if job["pid"]
            .as_u64()
            .is_none_or(|p| p <= 1 || p > crate::MAX_JS_SAFE_INTEGER) =>
        {
            ("unknown", "startup_pending")
        }
        "dead" => ("exited", "pid_absent"),
        "reused" => ("reused", "creation_time_changed"),
        "alive" if saved.is_null() && !truthy(&job["worker_started_at"]) => {
            ("unknown", "startup_pending")
        }
        "alive" if !saved.is_null() && saved["pid"] != job["pid"] => {
            ("unknown", "inconsistent_pid")
        }
        "alive" if actual["pid"] == job["pid"] => {
            let field = if truthy(&saved["linux_start"]) && truthy(&actual["linux_start"]) {
                "linux_start"
            } else {
                "born"
            };
            if !truthy(&actual[field]) {
                ("unknown", "creation_time_unavailable")
            } else if !truthy(&saved[field]) {
                ("unknown", "missing_identity")
            } else if saved[field] == actual[field] {
                ("matched", "creation_time_matches")
            } else if field == "linux_start" {
                ("reused", "creation_time_changed")
            } else {
                ("unknown", "ambiguous_precision")
            }
        }
        _ => ("unknown", "identity_unavailable"),
    };
    json!({"state":state,"reason":reason,"checked_at":f["observed_at"]})
}

fn cancel_marker<'a>(job: &'a Value, f: &'a Value) -> Option<&'a str> {
    if let Some(stamp) = nonempty(&job["cancel_requested_at"]) {
        return Some(stamp);
    }
    if !truthy(&job["spec_file"]) {
        return None;
    }
    let start = if seq(&job["workflow"])? > 1 {
        &job["execution_started_at"]
    } else {
        &job["started_at"]
    };
    (epoch(&f["cancel_marker"])? >= epoch(start)?).then(|| text(&f["cancel_marker"]).trim())
}

/// Match inspectJob, not applyWorkerExit: no recovery write or synthesized finish time.
pub fn inspect_job(job: &Value, f: &Value) -> Value {
    if terminal(&job["status"]) {
        return json!({"status":job["status"]});
    }
    let check = worker(job, f);
    let exited = gone(&check);
    let meta = metadata(job, f);
    let no_pid = !truthy(&job["pid"]);
    let wf = &job["workflow"];
    let mut view = json!({"worker_check":check});
    if terminal(&meta["status"])
        && (!truthy(wf) || exited || (no_pid && !truthy(&wf["resume_claim_token"])))
    {
        copy_fields(&mut view, meta, &["status", "reason", "finished_at"]);
    } else if no_pid && !truthy(&job["spec_file"]) && exists(job, f) {
        view["status"] = json!("done");
    } else if !exited {
        view["status"] = json!("running");
    } else if let Some(stamp) = cancel_marker(job, f) {
        view["status"] = json!("canceled");
        view["reason"] = json!("canceled");
        view["cancel_requested_at"] = json!(stamp);
    } else if wf["phase"] == "waiting_approval" {
        view["status"] = json!("attention");
        view["reason"] = json!("waiting_approval");
    } else if !truthy(&job["spec_file"]) && exists(job, f) {
        view["status"] = json!("done");
    } else {
        view["status"] = json!("crashed");
        view["reason"] = json!("worker_crashed");
    }
    view
}

pub(super) fn inspected(job: &Value, f: &Value) -> Value {
    let mut out = job.clone();
    let view = inspect_job(job, f);
    // JS spreads two explicit undefined fields when the status sidecar wins.
    if !terminal(&job["status"])
        && terminal(&metadata(job, f)["status"])
        && view["status"] != "running"
    {
        for k in ["reason", "finished_at"] {
            out.as_object_mut().unwrap().remove(k);
        }
    }
    merge(&mut out, &view);
    out
}

pub(super) fn monitor(job: &Value) -> Value {
    let mut out =
        json!({"execution_seq":seq(&job["workflow"]),"worker_started_at":job["worker_started_at"]});
    for k in ["worker_check", "cancel_requested_at"] {
        if truthy(&job[k]) {
            out[k] = job[k].clone();
        }
    }
    if job["worker_check"]["state"] == "unknown" {
        out["next_step"] = json!(format!(
            "Identity unverified; no signal authorized. \
            Recheck with braid observe {}",
            text(&job["id"])
        ));
    }
    let callbacks: Vec<_> = array(&job["callback_receipts"])
        .iter()
        .filter(|r| current(job, r))
        .map(|r| {
            let unknown = truthy(&r["outcome_unknown"]);
            json!({"kind":r["kind"],"status":if unknown {"unknown"} else {text(&r["status"])},
                "retryable":r["status"]=="failed" && !unknown})
        })
        .collect();
    if truthy(&job["report_reinject"]) || !callbacks.is_empty() {
        out["delivery"] = json!({"report":job["report_reinject"]["status"],"callbacks":callbacks});
    }
    out
}

/// Single-job CLI record, or the redacted compact MCP projection.
pub fn job_status(job: &Value, f: &Value, compact: bool) -> Value {
    let mut full = inspected(job, f);
    let extra = monitor(&full);
    merge(&mut full, &extra);
    if !compact {
        return full;
    }
    let mut slim = json!({});
    for k in [
        "id",
        "target",
        "status",
        "model",
        "effort",
        "readonly",
        "started_at",
        "finished_at",
        "reason",
        "worktree_branch",
        "verification",
        "execution_seq",
        "worker_check",
        "cancel_requested_at",
        "next_step",
        "delivery",
    ] {
        if !full[k].is_null() {
            slim[k] = full[k].clone();
        }
    }
    for (k, alt) in [
        ("thread_id", &full["conversation_id"]),
        ("flow_id", &full["workflow_task"]["flow_id"]),
        ("workflow_phase", &full["workflow"]["phase"]),
    ] {
        let v = if truthy(&full[k]) { &full[k] } else { alt };
        if truthy(v) {
            slim[k] = v.clone();
        }
    }
    serde_json::from_str(&redaction::redact(&slim.to_string(), false)).unwrap_or(Value::Null)
}

/// A fingerprint is opaque P1-03 evidence supplied by the config reader, not a destination.
pub fn callback_retry_reason(
    job: &Value,
    callbacks: &Value,
    kind: &str,
    expected: Option<&str>,
) -> Option<&'static str> {
    let kind = kind.trim();
    if !matches!(kind, "webhook" | "command") {
        return Some("invalid_kind");
    }
    let Some(r) = array(&job["callback_receipts"])
        .iter()
        .find(|r| r["kind"] == kind)
    else {
        return Some("missing_receipt");
    };
    if r["status"] == "unknown" || truthy(&r["outcome_unknown"]) {
        return Some("outcome_unknown");
    }
    if r["status"] == "pending" {
        return Some("in_flight");
    }
    if r["status"] != "failed" {
        return Some("not_failed");
    }
    let event = if job["status"] == "attention"
        && (job["reason"] == "waiting_approval" || job["workflow"]["phase"] == "waiting_approval")
    {
        "waiting_approval"
    } else {
        text(&job["status"])
    };
    if !current(job, r)
        || (!r["job_id"].is_null() && r["job_id"] != job["id"])
        || (!r["event"].is_null() && r["event"] != event)
        || expected.is_some_and(|id| !id.is_empty() && r["attempt_id"] != id)
    {
        return Some("execution_changed");
    }
    let events = array(&callbacks["events"]);
    let allowed = if events.is_empty() {
        matches!(event, "done" | "error" | "attention" | "waiting_approval")
    } else {
        events.iter().any(|e| e == event)
    };
    if !allowed
        || nonempty(&r["target_fingerprint"]).is_none()
        || callbacks["fingerprints"][kind] != r["target_fingerprint"]
    {
        return Some("config_changed");
    }
    None
}
