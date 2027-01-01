use super::{ReadResult, error, optional, read_file};
use crate::{ErrorCategory::CorruptState, MAX_JS_SAFE_INTEGER};
use serde_json::{Value, json};
use std::path::Path;

pub fn load_state(trajectory: &Path) -> ReadResult<Value> {
    match read_file(&trajectory.join("state.json"))? {
        None => Ok(json!({"jobs":[], "sessions":{}})),
        Some(bytes) => decode_state(&bytes),
    }
}

pub fn decode_state(bytes: &[u8]) -> ReadResult<Value> {
    let mut state: Value = serde_json::from_slice(bytes).map_err(|_| error(CorruptState))?;
    require(state.is_object() && safe_numbers(&state))?;
    if state["jobs"].is_null() {
        state["jobs"] = json!([]);
    }
    if state["sessions"].is_null() {
        state["sessions"] = json!({});
    }
    require(state["sessions"].is_object())?;
    for job in state["jobs"].as_array_mut().ok_or(error(CorruptState))? {
        normalize_job(job)?;
    }
    Ok(state)
}

fn require(valid: bool) -> ReadResult<()> {
    valid.then_some(()).ok_or(error(CorruptState))
}

fn safe_numbers(v: &Value) -> bool {
    match v {
        Value::Array(items) => items.iter().all(safe_numbers),
        Value::Object(map) => map.values().all(safe_numbers),
        Value::Number(n) => n
            .as_f64()
            .is_some_and(|f| f.abs() <= MAX_JS_SAFE_INTEGER as f64),
        _ => true,
    }
}

fn unsigned(v: &Value, min: u64) -> ReadResult<u64> {
    v.as_u64()
        .filter(|n| (min..=MAX_JS_SAFE_INTEGER).contains(n))
        .ok_or(error(CorruptState))
}

fn seq(v: &Value) -> ReadResult<u64> {
    if v.is_null() { Ok(1) } else { unsigned(v, 1) }
}

fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}

// Only UTC timestamps that round-trip through Date.toISOString, with optional .000.
fn timestamp(text: &str) -> Option<(u32, u32, u32, u32, u32, u32, u32)> {
    let (date, time) = text.strip_suffix('Z')?.split_once('T')?;
    let number = |s: &str, n| {
        (s.len() == n && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse::<u32>().ok())?
    };
    let mut parts = date.split('-');
    let year = parts.next()?;
    let year = match year.strip_prefix('+') {
        Some(digits) => number(digits, 6).filter(|y| *y >= 10000)?,
        None => number(year, 4).filter(|y| *y >= 1970)?,
    };
    let month = number(parts.next()?, 2)?;
    let day = number(parts.next()?, 2)?;
    if parts.next().is_some() {
        return None;
    }
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let last = match month {
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    let (time, ms) = time.split_once('.').unwrap_or((time, "000"));
    let mut parts = time.split(':');
    let hour = number(parts.next()?, 2)?;
    let minute = number(parts.next()?, 2)?;
    let second = number(parts.next()?, 2)?;
    let stamp = (year, month, day, hour, minute, second, number(ms, 3)?);
    (parts.next().is_none()
        && (1..=last).contains(&day)
        && hour < 24
        && minute < 60
        && second < 60
        && stamp <= (275760, 9, 13, 0, 0, 0, 0))
        .then_some(stamp)
}

fn dates(record: &Value, keys: &[&str]) -> ReadResult<()> {
    require(
        keys.iter()
            .all(|&k| record[k].is_null() || record[k].as_str().and_then(timestamp).is_some()),
    )
}

fn workflow(w: &mut Value) -> ReadResult<()> {
    require(w.is_object())?;
    if !w["phase"].is_null() {
        require(nonempty(&w["phase"]))?;
    }
    dates(w, &["resume_claimed_at"])?;
    let mut pending = Vec::new();
    if let Some(stages) = w.get("stages") {
        for stage in stages.as_array().ok_or(error(CorruptState))? {
            require(nonempty(&stage["key"]) && nonempty(&stage["phase"]))?;
            dates(stage, &["started_at", "finished_at", "approved_at"])?;
            if stage["phase"] == "waiting_approval" && stage["approved_at"].is_null() {
                pending.push(stage["key"].clone());
            }
        }
    }
    if !w["tasks"].is_null() {
        for task in w["tasks"].as_object().ok_or(error(CorruptState))?.values() {
            require(nonempty(&task["phase"]))?;
            dates(task, &["claimed_at"])?;
            seq(&task["execution_seq"])?;
        }
    }
    if let Some(multiple) = w.get("waiting_stages") {
        let multiple = multiple.as_array().ok_or(error(CorruptState))?;
        if pending.is_empty() {
            pending.extend_from_slice(multiple);
        }
    }
    if pending.is_empty() {
        pending.push(w["waiting_stage"].clone());
    }
    let mut waiting = Vec::new();
    if !matches!(w["phase"].as_str(), Some("done" | "canceled" | "failed")) {
        for item in pending {
            if nonempty(&item) && !waiting.contains(&item) {
                waiting.push(item);
            }
        }
    }
    w["execution_seq"] = seq(&w["execution_seq"])?.into();
    w["waiting_stage"] = waiting.first().cloned().unwrap_or_default();
    w["waiting_stages"] = Value::Array(waiting);
    Ok(())
}

fn identity(v: &Value) -> ReadResult<()> {
    unsigned(&v["pid"], 1)?;
    if !v["parent"].is_null() {
        unsigned(&v["parent"], 0)?;
    }
    Ok(())
}

fn terminal(v: &Value) -> bool {
    matches!(
        v.as_str(),
        Some("done" | "error" | "crashed" | "canceled" | "attention")
    )
}

fn normalize_job(job: &mut Value) -> ReadResult<()> {
    require(nonempty(&job["id"]) && nonempty(&job["target"]))?;
    require(
        terminal(&job["status"]) || matches!(job["status"].as_str(), Some("running" | "queued")),
    )?;
    for key in ["pid", "target_pid", "owner_pid"] {
        if !job[key].is_null() {
            if key == "pid" && terminal(&job["status"]) && job[key].as_u64() == Some(0) {
                job[key] = Value::Null;
            } else {
                unsigned(&job[key], 1)?;
            }
        }
    }
    for key in ["worker_identity", "target_identity", "owner_identity"] {
        if !job[key].is_null() {
            identity(&job[key])?;
        }
    }
    let descendants = &job["tree_cleanup"]["descendants"];
    if !descendants.is_null() {
        for row in descendants.as_array().ok_or(error(CorruptState))? {
            identity(row)?;
        }
    }
    dates(
        job,
        &[
            "started_at",
            "finished_at",
            "archived_at",
            "worker_started_at",
            "execution_started_at",
            "hard_deadline_at",
            "cancel_requested_at",
        ],
    )?;
    if !job["workflow"].is_null() {
        workflow(&mut job["workflow"])?;
    }
    job["execution_seq"] = seq(&job["workflow"]["execution_seq"])?.into();
    if job["callback_receipts"].is_null() {
        job["callback_receipts"] = json!([]);
    }
    for r in job["callback_receipts"]
        .as_array_mut()
        .ok_or(error(CorruptState))?
    {
        require(matches!(r["kind"].as_str(), Some("command" | "webhook")))?;
        require(matches!(
            r["status"].as_str(),
            Some("pending" | "delivered" | "failed" | "unknown")
        ))?;
        if !r["attempts"].is_null() {
            unsigned(&r["attempts"], 1)?;
        }
        dates(r, &["at"])?;
        r["execution_seq"] = seq(&r["execution_seq"])?.into();
    }
    Ok(())
}

pub fn same_worker(job: &Value, prior: &Value) -> bool {
    nonempty(&job["id"])
        && ["id", "started_at", "spec_file", "pid", "worker_started_at"]
            .iter()
            .all(|k| job.get(*k) == prior.get(*k))
        && seq(&job["workflow"]["execution_seq"])
            .is_ok_and(|n| seq(&prior["workflow"]["execution_seq"]) == Ok(n))
        && ["pid", "linux_start", "born"]
            .iter()
            .all(|k| job["worker_identity"].get(*k) == prior["worker_identity"].get(*k))
}

fn has_body(job: &Value) -> ReadResult<bool> {
    let Some(file) = job["result_file"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(false);
    };
    require(Path::new(file).is_absolute())?;
    Ok(optional(|| std::fs::metadata(file))?.is_some())
}

// Distinguish absent metadata (legacy) from unreadable JSON or a superseded execution.
fn final_status(job: &Value) -> ReadResult<Option<Value>> {
    let Some(file) = job["result_file"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(bytes) = read_file(Path::new(&format!("{file}.status.json")))? else {
        return Ok(None);
    };
    let meta: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let current = seq(&job["workflow"]["execution_seq"])?;
    if seq(&meta["execution_seq"]) == Ok(current) {
        Ok(Some(meta))
    } else {
        Ok(Some(Value::Null))
    }
}

pub fn has_current_result(job: &Value) -> ReadResult<bool> {
    if !has_body(job)? {
        return Ok(false);
    }
    if job["workflow"].is_null() {
        return Ok(true);
    }
    if job["status"] == "running" {
        return Ok(false);
    }
    Ok(match final_status(job)? {
        Some(meta) => terminal(&meta["status"]) && meta["status"] == job["status"],
        None => seq(&job["workflow"]["execution_seq"])? == 1,
    })
}

fn cancel_marker(job: &Value) -> ReadResult<Option<String>> {
    if nonempty(&job["cancel_requested_at"]) {
        return Ok(job["cancel_requested_at"].as_str().map(String::from));
    }
    let Some(spec) = job["spec_file"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(bytes) = read_file(Path::new(&format!("{spec}.cancel")))? else {
        return Ok(None);
    };
    let stamp = String::from_utf8_lossy(&bytes);
    let start = if seq(&job["workflow"]["execution_seq"])? > 1 {
        &job["execution_started_at"]
    } else {
        &job["started_at"]
    };
    Ok(timestamp(stamp.trim())
        .zip(start.as_str().and_then(timestamp))
        .filter(|(at, start)| at >= start)
        .map(|_| stamp.trim().into()))
}

/// Bind an asynchronously collected worker check to the authoritative record before inspecting it.
pub fn inspect_snapshot(job: &Value, probed: &Value, check: &Value) -> ReadResult<Value> {
    if !same_worker(job, probed) {
        return Err(error(crate::ErrorCategory::StaleEvidence));
    }
    inspect_job(job, check)
}

/// `check` is the host's createWorkerProbe(job) result for this exact worker snapshot.
pub fn inspect_job(job: &Value, check: &Value) -> ReadResult<Value> {
    if terminal(&job["status"]) {
        return Ok(json!({"status":job["status"]}));
    }
    let gone = matches!(check["state"].as_str(), Some("exited" | "reused"));
    let wf = &job["workflow"];
    let no_pid = job["pid"].is_null();
    let mut view = json!({"status":"running", "worker_check":check});
    if let Some(meta) = final_status(job)?
        && terminal(&meta["status"])
        && (wf.is_null() || gone || (no_pid && !nonempty(&wf["resume_claim_token"])))
    {
        for k in ["status", "reason", "finished_at"] {
            if let Some(v) = meta.get(k) {
                view[k] = v.clone();
            }
        }
        return Ok(view);
    }
    // A body alone is evidence only for old records, never for a rerun sharing the same path.
    let legacy = !nonempty(&job["spec_file"]) && seq(&wf["execution_seq"])? == 1;
    if no_pid && legacy && has_body(job)? {
        view["status"] = json!("done");
    } else if gone {
        let (status, reason) = if let Some(stamp) = cancel_marker(job)? {
            view["cancel_requested_at"] = stamp.into();
            ("canceled", "canceled")
        } else if wf["phase"] == "waiting_approval" {
            ("attention", "waiting_approval")
        } else if legacy && has_body(job)? {
            view["status"] = json!("done");
            return Ok(view);
        } else {
            ("crashed", "worker_crashed")
        };
        view["status"] = status.into();
        view["reason"] = reason.into();
    }
    Ok(view)
}
