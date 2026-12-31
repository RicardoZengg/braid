//! Keep waits interruptible: one native observation per JS tick, no blocking the
//! session that owns other turns and receives cancellation and checkpoint writes.
use super::{FlowResult, MAX_RESULT, Value, absolute, json, required};
use crate::commands::lifecycle::family;
use braid_core::{
    ErrorCategory, dispatch, lifecycle, observation,
    reader::{self, state, workspace::Workspace},
};
use std::{path::Path, time::Duration};

fn lookup(p: &Value) -> FlowResult<Value> {
    let ws = Workspace::open(absolute(&p["home"])?, absolute(&p["root"])?, None)
        .map_err(|_| "invalid_trajectory")?;
    match ws.lookup_job(p["id"].as_str()) {
        Ok(found) => Ok(json!(found)),
        Err(e) if e.category == ErrorCategory::NotFound => Ok(json!({"notFound":true})),
        Err(e) if e.category == ErrorCategory::CorruptState => Err("corrupt_state"),
        Err(_) => Err("state_read"),
    }
}

fn cancel(p: &Value) -> FlowResult<Value> {
    let id = required(&p["id"])?;
    let found = lookup(p)?;
    if found["notFound"] == true {
        return Ok(found);
    }
    let expected = p.get("expected").unwrap_or(&found["job"]);
    if expected["id"] != id || !state::same_worker(expected, &found["job"]) {
        return Err("stale_claim");
    }
    let dirs = family(absolute(&p["home"])?, absolute(&found["root"])?)
        .map_err(|_| "invalid_trajectory")?;
    let dirs = dirs.iter().map(|d| d.as_path()).collect::<Vec<&Path>>();
    let report =
        lifecycle::cancel_job_tree(&dirs, expected, Duration::ZERO).map_err(|e| {
            match e.category {
                ErrorCategory::StaleEvidence => "stale_claim",
                _ => "state_write",
            }
        })?;
    Ok(json!(report))
}

fn cancel_descendants(p: &Value) -> FlowResult<Value> {
    let found = lookup(p)?;
    if found["notFound"] == true {
        return Ok(found);
    }
    let dirs = family(absolute(&p["home"])?, absolute(&found["root"])?)
        .map_err(|_| "invalid_trajectory")?;
    let dirs = dirs.iter().map(|d| d.as_path()).collect::<Vec<&Path>>();
    let report =
        lifecycle::cancel_descendants(&dirs, &found["job"], Duration::ZERO).map_err(|e| match e
            .category
        {
            ErrorCategory::StaleEvidence => "stale_claim",
            _ => "state_write",
        })?;
    Ok(json!(report))
}

fn has_running_descendants(p: &Value) -> FlowResult<Value> {
    let found = lookup(p)?;
    if found["notFound"] == true {
        return Ok(json!({"running":false}));
    }
    let dirs = family(absolute(&p["home"])?, absolute(&found["root"])?)
        .map_err(|_| "invalid_trajectory")?;
    let dirs = dirs.iter().map(|d| d.as_path()).collect::<Vec<&Path>>();
    let running =
        lifecycle::has_running_descendants(&dirs, &found["job"]).map_err(|_| "state_read")?;
    Ok(json!({"running":running}))
}

pub(super) fn run(op: &str, p: &Value) -> FlowResult<Value> {
    match op {
        "family_dirs" => {
            let dirs = family(absolute(&p["home"])?, absolute(&p["root"])?)
                .map_err(|_| "invalid_trajectory")?;
            Ok(json!({"dirs":dirs}))
        }
        "lookup_job" => lookup(p),
        "same_worker" => Ok(json!({"same":state::same_worker(&p["job"], &p["expected"])})),
        "has_current_result" => {
            Ok(json!({"current":state::has_current_result(&p["job"]).map_err(|_| "state_read")?}))
        }
        "cancel_tree" => cancel(p),
        "cancel_descendants" => cancel_descendants(p),
        "has_running_descendants" => has_running_descendants(p),
        "await_job" => {
            let opts = lifecycle::WaitOptions::new(lifecycle::DurationSpec::Milliseconds { ms: 0 });
            match lifecycle::wait_for_job(absolute(&p["dir"])?, required(&p["id"])?, &opts) {
                Ok(out) => Ok(json!({"job":out.jobs[0], "status":out.jobs[0]["status"]})),
                Err(e) if e.category == ErrorCategory::NotFound => Ok(json!({"notFound":true})),
                Err(e) if e.category == ErrorCategory::CorruptState => Err("corrupt_state"),
                Err(_) => Err("state_read"),
            }
        }
        "read_job_text" => {
            let Some(bytes) =
                reader::read_file(absolute(&p["file"])?).map_err(|_| "read_failed")?
            else {
                return Ok(json!({"missing":true}));
            };
            let out = json!({"text":String::from_utf8_lossy(&bytes)});
            if out.to_string().len() > MAX_RESULT {
                return Ok(json!({"oversize":true}));
            }
            Ok(out)
        }
        "strip_footer" | "redact_text" => {
            let s = p["text"].as_str().ok_or("invalid_input")?;
            if op == "strip_footer" {
                Ok(json!({"text":dispatch::strip_deliverable_footer(s, false)}))
            } else {
                Ok(json!({"text":crate::redact(s)}))
            }
        }
        "progress_snapshot" => {
            let events = p["events"].as_array().ok_or("invalid_input")?;
            let mut snapshot = observation::replay_activity(events);
            snapshot["execution_seq"] = p["executionSeq"].clone();
            Ok(observation::bound_snapshot(snapshot))
        }
        _ => Err("unavailable"),
    }
}
