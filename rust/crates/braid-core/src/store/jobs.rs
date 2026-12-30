//! Per-trajectory registration and evidence-checked commits.
use super::{
    CORRUPT, Change, FAILED, INVALID, STALE, StoreResult, io_error, require, rows, text,
    transaction, valid_id,
};
pub use crate::reader::state::same_worker;
use crate::{EffectState, MAX_JS_SAFE_INTEGER, lock, reader::state::decode_state};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

pub(super) fn seq(job: &Value) -> Option<u64> {
    let value = &job["workflow"]["execution_seq"];
    if value.is_null() {
        Some(1)
    } else {
        value
            .as_u64()
            .filter(|n| (1..=MAX_JS_SAFE_INTEGER).contains(n))
    }
}
pub(super) fn equal(a: &Value, b: &Value, keys: &[&str]) -> bool {
    keys.iter().all(|&k| a.get(k) == b.get(k))
}
pub fn same_execution(job: &Value, prior: &Value) -> bool {
    text(&job["id"]).is_ok()
        && equal(job, prior, &["id", "started_at", "spec_file"])
        && seq(job).is_some()
        && seq(job) == seq(prior)
}
pub fn same_target_execution(job: &Value, prior: &Value) -> bool {
    same_worker(job, prior)
        && equal(
            job,
            prior,
            &["target_pid", "execution_started_at", "hard_deadline_at"],
        )
        && equal(
            &job["target_identity"],
            &prior["target_identity"],
            &["pid", "linux_start", "born", "parent"],
        )
        && equal(
            &job["tree_cleanup"],
            &prior["tree_cleanup"],
            &["confirmed", "descendants", "reason"],
        )
}
pub(super) fn index(state: &Value, expected: &Value) -> StoreResult<usize> {
    let id = text(&expected["id"])?;
    let mut matches = state["jobs"]
        .as_array()
        .ok_or(CORRUPT)?
        .iter()
        .enumerate()
        .filter(|(_, j)| j["id"] == id);
    let (i, current) = matches.next().ok_or(STALE)?;
    require(matches.next().is_none(), CORRUPT)?;
    require(same_execution(current, expected), STALE)?;
    Ok(i)
}
pub(super) fn validate(job: &Value) -> StoreResult<()> {
    decode_state(&serde_json::to_vec(&json!({"jobs":[job]})).map_err(|_| INVALID)?)
        .map(|_| ())
        .map_err(|_| INVALID)
}
fn artifact(dir: &Path, id: &str, suffix: &str) -> StoreResult<Value> {
    require(valid_id(id), INVALID)?;
    let path = dir.join("jobs").join(format!("{id}.{suffix}"));
    Ok(Value::from(path.to_str().ok_or(INVALID)?))
}
pub(super) fn insert(dir: &Path, state: &mut Value, mut job: Value) -> StoreResult<Value> {
    require(
        job["status"] == "running" && job["started_at"].is_string(),
        INVALID,
    )?;
    let id = text(&job["id"])?.to_owned();
    for (key, field) in [
        ("pending_followups", "child_id"),
        ("steer_receipts", "reserved_job_id"),
    ] {
        if !state[key].is_null() {
            require(
                !state[key]
                    .as_array()
                    .ok_or(CORRUPT)?
                    .iter()
                    .any(|r| r[field] == id),
                STALE,
            )?;
        }
    }
    let jobs = state["jobs"].as_array_mut().ok_or(CORRUPT)?;
    require(!jobs.iter().any(|j| j["id"] == id), STALE)?;
    for (field, suffix) in [
        ("spec_file", "spec.json"),
        ("events_file", "events.jsonl"),
        ("progress_file", "progress.json"),
        ("result_file", "result.md"),
        ("log_file", "log"),
    ] {
        let path = artifact(dir, &id, suffix)?;
        require(
            job.get(field).is_none_or(|v| {
                Path::new(v.as_str().unwrap_or_default()) == Path::new(path.as_str().unwrap())
            }),
            INVALID,
        )?;
        job[field] = path;
    }
    validate(&job)?;
    jobs.push(job.clone());
    Ok(job)
}
/// `None` keeps historical trajectories unbound. The parent prepares the trusted jobs directory.
pub fn register_job(dir: &Path, root: Option<&Path>, job: Value) -> StoreResult<Value> {
    transaction(dir, |state| {
        if let Some(root) = root {
            require(root.is_absolute(), INVALID)?;
            state["workspace_root"] = root.to_str().ok_or(INVALID)?.into();
        }
        insert(dir, state, job).map(Change::Write)
    })
}
fn running<'a>(state: &'a mut Value, prior: &Value) -> StoreResult<&'a mut Value> {
    let i = index(state, prior)?;
    let job = &mut state["jobs"][i];
    require(
        job["status"] == "running"
            && same_worker(job, prior)
            && job["workflow"]["resume_claim_token"] == prior["workflow"]["resume_claim_token"],
        STALE,
    )?;
    Ok(job)
}
fn identity_ok(pid: u64, v: &Value) -> bool {
    v.is_null()
        || (v["pid"] == pid
            && ["born", "linux_start"]
                .iter()
                .all(|&k| v[k].is_null() || v[k].is_string()))
}
pub fn record_worker(
    dir: &Path,
    prior: &Value,
    pid: u64,
    started_at: &str,
    identity: Value,
) -> StoreResult<Value> {
    transaction(dir, |state| {
        let job = running(state, prior)?;
        require(
            job["worker_started_at"].is_null() && (job["pid"].is_null() || job["pid"] == pid),
            STALE,
        )?;
        require(identity_ok(pid, &identity), INVALID)?;
        job["pid"] = pid.into();
        job["worker_started_at"] = started_at.into();
        if job["worker_identity"].is_null() {
            job["worker_identity"] = identity;
        } else {
            require(
                equal(
                    &job["worker_identity"],
                    &identity,
                    &["pid", "born", "linux_start"],
                ),
                STALE,
            )?;
        }
        if let Some(wf) = job.get_mut("workflow").and_then(Value::as_object_mut) {
            wf.remove("resume_claim_token");
            wf.remove("resume_claimed_at");
        }
        validate(job)?;
        Ok(Change::Write(job.clone()))
    })
}
pub struct Target<'a> {
    pub pid: u64,
    pub identity: Value,
    pub started_at: &'a str,
    pub hard_deadline_at: Option<&'a str>,
    pub cleanup: Option<Value>,
}
pub fn record_target(dir: &Path, prior: &Value, target: &Target<'_>) -> StoreResult<Value> {
    transaction(dir, |state| {
        let job = running(state, prior)?;
        require(
            same_target_execution(job, prior) && job["pid"].is_u64(),
            STALE,
        )?;
        require(identity_ok(target.pid, &target.identity), INVALID)?;
        let launch = job["target_pid"].is_null();
        let adding_identity = job["target_identity"].is_null() && !target.identity.is_null();
        if adding_identity {
            require(job["cancel_requested_at"].is_null(), STALE)?;
            text(&target.identity["born"])?;
        }
        if launch {
            require(
                job["execution_started_at"].is_null()
                    && job["target_identity"].is_null()
                    && job["tree_cleanup"].is_null(),
                STALE,
            )?;
            require(
                target
                    .cleanup
                    .as_ref()
                    .is_none_or(|r| r["confirmed"] == false && r["reason"] == "cleanup_pending"),
                INVALID,
            )?;
            job["tree_cleanup"] = json!({"confirmed":false,"reason":"cleanup_pending"});
        } else {
            require(
                job["target_pid"] == target.pid
                    && job["execution_started_at"] == target.started_at
                    && job["hard_deadline_at"] == json!(target.hard_deadline_at)
                    && job["tree_cleanup"]["confirmed"] == false
                    && job["tree_cleanup"]["reason"] == "cleanup_pending"
                    && (adding_identity != target.cleanup.is_some()),
                STALE,
            )?;
        }
        job["target_pid"] = target.pid.into();
        job["execution_started_at"] = target.started_at.into();
        job["hard_deadline_at"] = json!(target.hard_deadline_at);
        if job["target_identity"].is_null() {
            job["target_identity"] = target.identity.clone();
        } else if !target.identity.is_null() {
            require(
                equal(
                    &job["target_identity"],
                    &target.identity,
                    &["pid", "born", "linux_start", "parent"],
                ),
                STALE,
            )?;
        }
        if let Some(cleanup) = &target.cleanup {
            require(cleanup["confirmed"].is_boolean(), INVALID)?;
            let receipt = job["tree_cleanup"].as_object_mut().ok_or(CORRUPT)?;
            for key in ["reason", "descendants"] {
                receipt.remove(key);
            }
            receipt.extend(cleanup.as_object().unwrap().clone());
        }
        validate(job)?;
        Ok(Change::Write(job.clone()))
    })
}

#[derive(Default)]
pub struct Report<'a> {
    pub body: &'a str,
    pub status: &'a str,
    pub finished_at: &'a str,
    pub reason: Option<&'a str>,
    pub warnings: bool,
    pub verification: Option<Value>,
    pub failure_certainty: Option<Value>,
    pub native: Option<Value>,
}

pub(super) fn terminal(status: &Value) -> bool {
    matches!(
        status.as_str(),
        Some("done" | "error" | "canceled" | "attention" | "crashed")
    )
}

pub fn publish_result(dir: &Path, expected: &Value, report: &Report<'_>) -> StoreResult<Value> {
    publish_result_until(dir, expected, report, None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PublishStep {
    Body,
    Metadata,
    State,
}

/// Fault-injection seam: stop immediately before the selected replacement. No external
/// callbacks under state.lock; partial publication is not a signal to replay dispatch.
#[doc(hidden)]
pub fn publish_result_until(
    dir: &Path,
    expected: &Value,
    report: &Report<'_>,
    stop: Option<PublishStep>,
) -> StoreResult<Value> {
    let mut published = false;
    let result = transaction(dir, |state| {
        let completed = state["completed_seq"].as_u64().unwrap_or(0);
        require(completed < MAX_JS_SAFE_INTEGER, CORRUPT)?;
        let job = running(state, expected)?;
        require(
            same_target_execution(job, expected)
                && job["result_file"] == expected["result_file"]
                && job["cancel_requested_at"] == expected["cancel_requested_at"],
            STALE,
        )?;
        require(
            report.status != "done" || job["cancel_requested_at"].is_null(),
            STALE,
        )?;
        let file = Path::new(text(&job["result_file"])?);
        let wanted = artifact(dir, text(&job["id"])?, "result.md")?;
        require(
            file == Path::new(text(&wanted)?)
                && fs::symlink_metadata(dir.join("jobs"))
                    .map_err(io_error)?
                    .is_dir(),
            INVALID,
        )?;
        let mut meta = json!({
            "status":report.status,"finished_at":report.finished_at,
            "reason":report.reason,"warnings":report.warnings
        });
        require(terminal(&meta["status"]), INVALID)?;
        for (field, value) in [
            ("verification", &report.verification),
            ("failure_certainty", &report.failure_certainty),
            ("native", &report.native),
        ] {
            if let Some(v) = value
                .as_ref()
                .or_else(|| job.get(field))
                .filter(|v| !v.is_null())
            {
                meta[field] = v.clone();
            }
        }
        let mut done = job.clone();
        done.as_object_mut()
            .unwrap()
            .extend(meta.as_object().unwrap().clone());
        done["completed_seq"] = (completed + 1).into();
        validate(&done)?;
        if !job["workflow"].is_null() {
            meta["execution_seq"] = json!(seq(job));
        }
        let mut bytes = serde_json::to_vec_pretty(&meta).map_err(|_| INVALID)?;
        bytes.push(b'\n');
        // All three renames share the JS lock: a rerun cannot reuse this path between them.
        require(stop != Some(PublishStep::Body), FAILED)?;
        lock::write_atomic(file, report.body.as_bytes()).map_err(io_error)?;
        published = true;
        require(stop != Some(PublishStep::Metadata), FAILED)?;
        lock::write_atomic(&file.with_added_extension("status.json"), &bytes).map_err(io_error)?;
        require(stop != Some(PublishStep::State), FAILED)?;
        require(same_target_execution(job, expected), STALE)?;
        *job = done.clone();
        state["completed_seq"] = (completed + 1).into();
        Ok(Change::Write(done))
    });
    result.map_err(|mut e| {
        if published {
            e.effect = EffectState::Unknown;
        }
        e
    })
}

/// All expected executions must still exist. Unchanged ids are omitted from the result.
pub fn archive_jobs(
    dir: &Path,
    expected: &[Value],
    stamp: Option<&str>,
) -> StoreResult<Vec<String>> {
    transaction(dir, |state| {
        let mut updated = vec![];
        for prior in expected {
            let i = index(state, prior)?;
            let job = &mut state["jobs"][i];
            if job["archived_at"].is_string() == stamp.is_some() {
                continue;
            }
            require(job["archived_at"] == prior["archived_at"], STALE)?;
            if let Some(at) = stamp {
                job["archived_at"] = at.into();
                validate(job)?;
            } else {
                job.as_object_mut().unwrap().remove("archived_at");
            }
            updated.push(text(&job["id"])?.to_owned());
        }
        Ok(if updated.is_empty() {
            Change::Keep(updated)
        } else {
            Change::Write(updated)
        })
    })
}

/// P4-03 supplies raw snapshots and the plan from the same preflight. No unlink here.
pub fn mark_deleted_with_pending_artifacts(
    dir: &Path,
    expected: &[Value],
    plan: &[Value],
) -> StoreResult<()> {
    transaction(dir, |state| {
        let mut removed = HashSet::new();
        for prior in expected {
            let i = index(state, prior)?;
            require(
                state["jobs"][i] == *prior && terminal(&prior["status"]),
                STALE,
            )?;
            let id = text(&prior["id"])?;
            require(removed.insert(id), INVALID)?;
            state["sessions"].as_object_mut().ok_or(CORRUPT)?.remove(id);
        }
        for item in plan {
            let name = text(&item["name"])?;
            require(
                removed.contains(text(&item["id"])?)
                    && !name.contains(['/', '\\', ':', '\0'])
                    && !matches!(name, "." | ".."),
                INVALID,
            )?;
            text(&item["identity"])?;
        }
        if removed.is_empty() {
            return Ok(Change::Keep(()));
        }
        state["jobs"]
            .as_array_mut()
            .unwrap()
            .retain(|j| !removed.contains(j["id"].as_str().unwrap()));
        for key in [
            "pending_followups",
            "steer_receipts",
            "followup_receipts",
            "checkpoint_receipts",
        ] {
            if !state[key].is_null() {
                rows(state, key)?
                    .retain(|r| !r["job_id"].as_str().is_some_and(|id| removed.contains(id)));
            }
        }
        if !plan.is_empty() {
            rows(state, "pending_artifacts")?.extend_from_slice(plan);
        }
        Ok(Change::Write(()))
    })
}

/// Remove only completed entries from a previously committed plan, preserving concurrent additions.
pub fn settle_artifacts(dir: &Path, completed: &[Value]) -> StoreResult<()> {
    transaction(dir, |state| {
        let plan = rows(state, "pending_artifacts")?;
        require(completed.iter().all(|r| plan.contains(r)), STALE)?;
        if completed.is_empty() {
            return Ok(Change::Keep(()));
        }
        plan.retain(|row| !completed.contains(row));
        if plan.is_empty() {
            state.as_object_mut().unwrap().remove("pending_artifacts");
        }
        Ok(Change::Write(()))
    })
}

pub fn note_session(dir: &Path, key: &str, note: &str) -> StoreResult<String> {
    let key = key.trim();
    require(
        dir.is_absolute()
            && !key.is_empty()
            && !key.contains('\0')
            && key.encode_utf16().count() <= 256,
        INVALID,
    )?;
    let spaces = note.replace(char::is_control, " ");
    let clean = spaces
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect::<String>()
        .trim_end()
        .to_owned();
    fs::create_dir_all(dir).map_err(io_error)?;
    lock::read_modify_write_json(
        &dir.join("session-notes.json"),
        &dir.join("session-notes.lock"),
        Default::default(),
        |notes| {
            if clean.is_empty() {
                notes.as_object_mut().unwrap().remove(key);
            } else {
                notes[key] = clean.clone().into();
            }
            Ok(Some(()))
        },
    )
    .map_err(io_error)?;
    Ok(clean)
}
