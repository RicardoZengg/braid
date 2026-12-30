use super::{
    array, bound_snapshot, context_window, copy_fields,
    diagnostics::log_info,
    failure_certainty, has_current_result, merge, nonempty, parse_decision_block, pending_decision,
    progress_health, recovery_hint,
    redaction::redact,
    status, text,
    time::{epoch, seconds},
    truthy,
};
use serde_json::{Value, json};

fn elapsed(start: &Value, end: &Value) -> Value {
    json!(epoch(start).zip(epoch(end)).map(|(a, b)| seconds(b - a)))
}

fn mask(v: &mut Value, key: &str) {
    if let Some(s) = v[key].as_str() {
        v[key] = json!(redact(s, true));
    }
}

fn live(j: &Value, f: &Value) -> Value {
    let mut s = if status::current(j, &f["progress"]) {
        f["progress"].clone()
    } else {
        json!({"live_state":"initializing","recent_activities":[],"latest_text":null,
            "last_event_at":null,"warnings":["No activity record is available for this job yet."]})
    };
    if let Some(tool) = s.get_mut("active_tool") {
        mask(tool, "summary");
    }
    if let Some(Value::Array(items)) = s.get_mut("recent_activities") {
        for item in items {
            mask(item, "input_preview");
            mask(item, "output_preview");
        }
    } else {
        s["recent_activities"] = json!([]);
    }
    let decision = pending_decision(j, &s);
    let health = progress_health(j, &s, f);
    merge(&mut s, &health);
    for key in ["last_progress_at", "stuck_notice"] {
        if !truthy(&s[key]) {
            s[key] = Value::Null;
        }
    }
    if !decision.is_null() {
        s["pending_decision"] = decision;
    }
    s["touched_files_count"] = json!(array(&s["touched_files"]).len());
    s["context_window"] = context_window(
        text(&j["target"]),
        text(&j["model"]),
        &s["usage"],
        &Value::Null,
    );
    s["elapsed_seconds"] = elapsed(&j["started_at"], &f["observed_at"]);
    let mut details = json!({"raw_output":j["events_file"]});
    if let Some(v) = j.get("log_file") {
        details["diagnostics"] = v.clone();
    }
    if let Some(v) = j.get("result_file") {
        details["result"] = v.clone();
    }
    s["details"] = details;
    s
}

fn summary(state: &str, reason: &str, gate: &str) -> String {
    match (state, reason, gate) {
        ("attention", "waiting_approval", _) => "Workflow is waiting for approval.",
        ("attention", "blocked", "missing") => "Required verification evidence is missing.",
        ("attention", "blocked", "failed") => "Required verification failed.",
        ("attention", "blocked", _) => {
            "Flow halted on a blocker; inspect the blocker report before rerunning."
        }
        ("attention", _, _) => {
            "Timeout with a resumable conversation; ask the user whether to continue."
        }
        _ => return format!("Job {state}; inspect the retained report and diagnostics."),
    }
    .to_owned()
}

fn terminal(j: &Value, f: &Value) -> Value {
    let meta = status::metadata(j, f);
    let end = if truthy(&j["finished_at"]) {
        &j["finished_at"]
    } else {
        &meta["finished_at"]
    };
    let clock = if epoch(end).is_none_or(|t| t == 0) {
        &f["observed_at"]
    } else {
        end
    };
    let available = has_current_result(j, f);
    let id = text(&j["id"]);
    let mut s = json!({"finished_at":end,"result_available":available,
        "elapsed_seconds":elapsed(&j["started_at"],clock),
        "collection":{"command":format!("braid result {id}"),
            "instruction":"Collect the existing wait session if one is pending; otherwise use \
                `result` for the full output."}});
    copy_fields(&mut s, j, &["result_file"]);
    let native = if truthy(&meta["native"]) {
        &meta["native"]
    } else {
        &j["native"]
    };
    if truthy(native) {
        s["native"] = native.clone();
    }
    let stored = if available {
        let tail = text(&f["result_tail"]);
        let start = tail.ceil_char_boundary(tail.len().saturating_sub(8192));
        parse_decision_block(&tail[start..], true)
    } else {
        Value::Null
    };
    let decision = pending_decision(j, &json!({"pending_decision":stored}));
    if !decision.is_null() {
        s["pending_decision"] = decision;
    }
    let state = text(&j["status"]);
    if state != "done" {
        let reason = nonempty(&j["reason"])
            .or_else(|| nonempty(&meta["reason"]))
            .unwrap_or(match state {
                "crashed" => "worker_crashed",
                "canceled" => "canceled",
                _ => "job_error",
            });
        let mut combined = j.clone();
        merge(&mut combined, meta);
        combined["reason"] = json!(reason);
        s["reason"] = json!(reason);
        s["summary"] = json!(summary(
            state,
            reason,
            text(&j["workflow"]["gate_blocked"]["reason"])
        ));
        for k in ["conversation_id", "model", "effort"] {
            s[k] = if truthy(&j[k]) {
                j[k].clone()
            } else {
                Value::Null
            };
        }
        s["failure_certainty"] = json!(failure_certainty(&combined, reason));
        s["recovery"] = recovery_hint(&combined);
        log_info(&mut s, f);
        s["details"] = json!({"raw_output":j["events_file"],"snapshot":j["progress_file"]});
        if let Some(v) = j.get("log_file") {
            s["details"]["diagnostics"] = v.clone();
        }
        if state == "crashed" {
            s["liveness_note"] = json!(
                "The worker pid is not visible from this process. If the job \
                was started from an unsandboxed/MCP context, rerun wait/status/result from the \
                same context before treating it as crashed."
            );
        }
    }
    s
}

/// Project exactly the current progress or terminal record. Stored `stall_signal` is worker
/// evidence; a read never silently reclassifies an older snapshot as a failed job.
pub fn observe(job: &Value, f: &Value) -> Value {
    let j = status::inspected(job, f);
    let mut out = if j["status"] == "running" {
        live(&j, f)
    } else {
        terminal(&j, f)
    };
    merge(&mut out, &status::monitor(&j));
    copy_fields(&mut out, &j, &["target", "status", "started_at"]);
    out["job_id"] = j["id"].clone();
    out["readonly"] = json!(truthy(&j["readonly"]));
    out["observed_at"] = f["observed_at"].clone();
    bound_snapshot(out)
}

pub fn observe_json(job: &Value, f: &Value) -> String {
    let mut line = observe(job, f).to_string();
    line.push('\n');
    line
}
