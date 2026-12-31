//! The requester publishes a marker; only the long-lived owner can stop its pinned target.
use super::{
    WaitEvent, error, identity, now, text,
    wait::{read_job, receive, worker_check},
};
use crate::{
    EffectState, ErrorCategory, MAX_JS_SAFE_INTEGER, lock,
    process::{CleanupEvidence, IdentityCheckResult as Check, ManagedProcess},
    reader::state,
    store::{StoreResult, jobs},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    sync::mpsc::Receiver,
    time::{Duration, Instant},
};

#[derive(Debug, Serialize)]
pub struct Remaining {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
pub struct CancelReport {
    pub ok: bool,
    pub interrupted: bool,
    pub job: Value,
    /// Newly registered requests, not evidence that the associated processes have exited.
    pub requested: Vec<String>,
    pub remaining: Vec<Remaining>,
}

fn same_target(current: &Value, prior: &Value) -> bool {
    jobs::same_execution(current, prior)
        && [
            "pid",
            "target_pid",
            "execution_started_at",
            "parent_job_id",
            "flow_id",
        ]
        .iter()
        .all(|&k| prior[k].is_null() || current[k] == prior[k])
        && (prior["worker_started_at"].is_null() || jobs::same_worker(current, prior))
        && ["worker_identity", "target_identity"].iter().all(|&key| {
            prior[key].is_null()
                || ["pid", "born", "linux_start"]
                    .iter()
                    .all(|&k| current[key][k] == prior[key][k])
        })
}

fn channel(dir: &Path, job: &Value, key: &str, suffix: &str) -> io::Result<PathBuf> {
    let id = text(&job["id"]);
    let jobs = dir.join("jobs");
    let file = jobs.join(format!("{id}.{suffix}"));
    if id.is_empty()
        || matches!(id, "." | "..")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || file != Path::new(text(&job[key]))
        || !fs::symlink_metadata(jobs)?.is_dir()
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

fn marker(dir: &Path, job: &Value) -> io::Result<PathBuf> {
    Ok(channel(dir, job, "spec_file", "spec.json")?.with_added_extension("cancel"))
}

fn paused(job: &Value) -> bool {
    job["target"] == "flow"
        && job["status"] == "attention"
        && job["workflow"]["phase"] == "waiting_approval"
}

fn archive(job: &mut Value, key: &str, history: &str, mut items: Vec<Value>, cap: usize) {
    job.as_object_mut().unwrap().remove(key);
    if items.is_empty() {
        return;
    }
    let mut prior = job[history].take().as_array().cloned().unwrap_or_default();
    prior.append(&mut items);
    prior.drain(..prior.len().saturating_sub(cap));
    job[history] = prior.into();
}

// No live owner is needed for a paused approval. Invalidate the old generation in the same
// transaction as the replacement report, so a late approval/worker cannot commit over it.
fn cancel_approval(dir: &Path, job: &mut Value, at: &str) -> io::Result<()> {
    let seq = job["workflow"]["execution_seq"].as_u64().unwrap_or(1);
    if seq >= MAX_JS_SAFE_INTEGER {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut receipts = job["callback_receipts"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for r in &mut receipts {
        if r["execution_seq"].is_null() {
            r["execution_seq"] = seq.into();
        }
    }
    archive(
        job,
        "callback_receipts",
        "callback_receipt_history",
        receipts,
        50,
    );
    job.as_object_mut().unwrap().remove("callback_summary");
    let report = job["report_reinject"].clone();
    let reports = if report["status"].is_string() {
        vec![report]
    } else {
        vec![]
    };
    archive(
        job,
        "report_reinject",
        "report_reinject_history",
        reports,
        20,
    );
    let wf = &mut job["workflow"];
    wf["execution_seq"] = (seq + 1).into();
    for k in ["resume_claim_token", "resume_claimed_at", "gate_blocked"] {
        wf.as_object_mut().unwrap().remove(k);
    }
    wf["phase"] = "canceled".into();
    wf["waiting_stage"] = Value::Null;
    wf["waiting_stages"] = json!([]);
    wf["error"] = "Canceled by user.".into();
    if let Some(stages) = wf["stages"].as_array_mut() {
        for stage in stages.iter_mut().filter(|s| {
            matches!(
                text(&s["phase"]),
                "running" | "waiting_approval" | "claimed"
            )
        }) {
            stage["phase"] = "canceled".into();
            if stage["finished_at"].is_null() {
                stage["finished_at"] = at.into();
            }
        }
    }
    if let Some(tasks) = wf["tasks"].as_object_mut() {
        for task in tasks
            .values_mut()
            .filter(|t| matches!(text(&t["phase"]), "running" | "claimed"))
        {
            task["phase"] = "canceled".into();
        }
    }
    if !job["result_file"].is_null() {
        let file = channel(dir, job, "result_file", "result.md")?;
        let meta = json!({"status":"canceled","reason":"canceled","execution_seq":seq+1,"finished_at":at,"warnings":false});
        let body = format!("Workflow {} canceled by user.\n", text(&job["id"]));
        lock::write_atomic(&file, body.as_bytes())?;
        lock::write_atomic(
            &file.with_added_extension("status.json"),
            &serde_json::to_vec(&meta)?,
        )?;
    }
    job["status"] = "canceled".into();
    job["reason"] = "canceled".into();
    job["finished_at"] = at.into();
    Ok(())
}

fn register(
    dir: &Path,
    prior: &Value,
    parent: Option<(&Path, &Value)>,
    left: Duration,
) -> StoreResult<(Value, bool)> {
    if prior["status"] != "running" && !paused(prior) {
        return Ok((prior.clone(), false));
    }
    let mut result = Err(error(ErrorCategory::StaleEvidence));
    let mut writing = false;
    let options = lock::LockOptions {
        timeout: if left.is_zero() {
            Duration::from_secs(5)
        } else {
            left.clamp(Duration::from_millis(500), Duration::from_secs(10))
        },
    };
    // store::transaction is private. Use its lock and store predicates, never write normalized
    // reader defaults back, and never probe the process table while holding state.lock.
    lock::update_trajectory_state(dir, options, |raw| {
        let state = state::decode_state(&serde_json::to_vec(raw)?)
            .map_err(|_| io::ErrorKind::InvalidData)?;
        let mut found = state["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .filter(|(_, j)| j["id"] == prior["id"]);
        let Some((i, current)) = found.next() else {
            return Ok(None);
        };
        if found.next().is_some() || !same_target(current, prior) {
            return Ok(None);
        }
        // A parent can resume while we wait for this child's lock. Recheck after acquisition,
        // never taking a second lock (cross-trajectory reads see an atomic snapshot).
        if let Some((root, expected)) = parent {
            let valid = if dir == root {
                state["jobs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|j| same_target(j, expected))
            } else {
                read_job(root, text(&expected["id"])).is_ok_and(|j| same_target(&j, expected))
            };
            if !valid {
                return Ok(None);
            }
        }
        // Publication can win the lock between the tree scan and a retry. Observe it, never
        // re-register the marker or convert a racing completion into a cancellation.
        if prior["status"] == "running" && current["status"] != "running" {
            result = Ok((current.clone(), false));
            return Ok(None);
        }
        let job = &mut raw["jobs"][i];
        if paused(prior) {
            if !paused(current) || current["workflow"] != prior["workflow"] {
                return Ok(None);
            }
            writing = true;
            cancel_approval(dir, job, &now())?;
        } else {
            let file = marker(dir, job)?;
            if !job["cancel_requested_at"].is_null() {
                if fs::symlink_metadata(&file).is_ok_and(|m| m.is_file())
                    && fs::read_to_string(&file)? == job["cancel_requested_at"]
                {
                    result = Ok((current.clone(), false));
                    return Ok(None);
                }
            } else {
                // Do not invalidate a result which reached the sidecar before state.json.
                let view = state::inspect_job(current, &Value::Null)
                    .map_err(|_| io::ErrorKind::InvalidData)?;
                if view["status"] != "running" {
                    return Ok(None);
                }
                job["cancel_requested_at"] = now().into();
            }
            writing = true;
            lock::write_atomic(&file, text(&job["cancel_requested_at"]).as_bytes())?;
        }
        result = Ok((job.clone(), true));
        Ok(Some(()))
    })
    .map_err(|e| {
        let mut err = error(match e.kind() {
            io::ErrorKind::InvalidInput => ErrorCategory::InvalidInput,
            io::ErrorKind::InvalidData => ErrorCategory::CorruptState,
            _ => ErrorCategory::ExecutionFailed,
        });
        if writing {
            err.effect = EffectState::Unknown;
        }
        err
    })?;
    result
}

/// Called by the owner, not by a CLI with an arbitrary PID. A refused comparison does not
/// consume the actual owner's cleanup opportunity. Persist real receipts, including failures.
pub fn terminate_registered(
    dir: &Path,
    expected: &Value,
    owner: &mut ManagedProcess,
    timeout: Duration,
) -> StoreResult<CleanupEvidence> {
    let start = Instant::now();
    let job = read_job(dir, text(&expected["id"]))?;
    let stale = error(ErrorCategory::StaleEvidence);
    if !jobs::same_target_execution(&job, expected)
        || job["status"] != "running"
        || job["cancel_requested_at"].is_null()
        || job["tree_cleanup"]["reason"] != "cleanup_pending"
        || job["tree_cleanup"]["confirmed"] != false
    {
        return Err(stale);
    }
    let file = marker(dir, &job).map_err(|_| stale)?;
    if !fs::symlink_metadata(&file).is_ok_and(|m| m.is_file())
        || fs::read_to_string(file).map_err(|_| stale)? != job["cancel_requested_at"]
    {
        return Err(stale);
    }
    let refuse = |reason: &str| CleanupEvidence {
        confirmed: false,
        reason: Some(reason.into()),
        remaining_pids: vec![],
        method: "identity_check",
    };
    if job["worker_started_at"].is_null() {
        return Ok(refuse("identity_unknown"));
    }
    match worker_check(&job) {
        Check::Matched => {}
        Check::Reused => return Ok(refuse("identity_reused")),
        _ => return Ok(refuse("identity_unknown")),
    }
    let Some(id) = identity(&job, "target_pid", "target_identity") else {
        return Ok(refuse("identity_unknown"));
    };
    let receipt = owner.terminate_if_matches(&id, timeout.saturating_sub(start.elapsed()));
    if id.compare(owner.identity()) != Check::Matched {
        return Ok(receipt);
    }
    let target = jobs::Target {
        pid: id.pid.into(),
        identity: job["target_identity"].clone(),
        started_at: text(&job["execution_started_at"]),
        hard_deadline_at: job["hard_deadline_at"].as_str(),
        cleanup: Some(json!(receipt)),
    };
    jobs::record_target(dir, &job, &target).map_err(|mut e| {
        e.effect = EffectState::Unknown;
        e
    })?;
    Ok(receipt)
}

fn scan<'a>(dirs: &[&'a Path], expected: &Value) -> StoreResult<Vec<(&'a Path, Value)>> {
    let first = *dirs.first().ok_or(error(ErrorCategory::InvalidInput))?;
    let mut all = vec![];
    let mut root = None;
    for &dir in dirs {
        let mut state = state::load_state(dir)?;
        for job in state["jobs"].as_array_mut().unwrap() {
            if dir == first && job["id"] == expected["id"] && root.is_none() {
                root = Some(job.take());
            } else {
                all.push((dir, job.take()));
            }
        }
    }
    let root = root.ok_or(error(ErrorCategory::NotFound))?;
    if !same_target(&root, expected) {
        return Err(error(ErrorCategory::StaleEvidence));
    }
    let mut visited = HashSet::from([text(&root["id"])]);
    loop {
        let size = visited.len();
        for (_, job) in &all {
            if visited.contains(text(&job["parent_job_id"]))
                || visited.contains(text(&job["flow_id"]))
            {
                visited.insert(text(&job["id"]));
            }
        }
        if size == visited.len() {
            break;
        }
    }
    let mut tree = vec![(first, root.clone())];
    tree.extend(
        all.iter()
            .filter(|(_, job)| visited.contains(text(&job["id"])))
            .cloned(),
    );
    if tree.len() != visited.len() {
        return Err(error(ErrorCategory::CorruptState));
    }
    Ok(tree)
}

fn blocker(job: &Value, worker: Check) -> Option<String> {
    let running = job["status"] == "running";
    let cleanup = &job["tree_cleanup"];
    if !cleanup.is_null()
        && cleanup["confirmed"] != true
        && (!running || cleanup["reason"] != "cleanup_pending")
    {
        return Some(
            cleanup["reason"]
                .as_str()
                .filter(|s| {
                    s.len() <= 64
                        && s.starts_with(|c: char| c.is_ascii_lowercase())
                        && s.bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                })
                .unwrap_or("cleanup_unconfirmed")
                .into(),
        );
    }
    if running || (!job["cancel_requested_at"].is_null() && !job["pid"].is_null()) {
        match worker {
            Check::Reused => return Some("identity_reused".into()),
            Check::Unknown => return Some("identity_unknown".into()),
            Check::Dead if running => return Some("worker_exited".into()),
            _ => {}
        }
        if running && !job["target_pid"].is_null() && cleanup["confirmed"] != true {
            match identity(job, "target_pid", "target_identity").map(|id| id.check()) {
                Some(Check::Reused) => return Some("identity_reused".into()),
                Some(Check::Matched | Check::Dead) => {}
                _ => return Some("identity_unknown".into()),
            }
        }
        if worker == Check::Matched {
            return Some("worker_running".into());
        }
    }
    if !job["target_pid"].is_null() && cleanup["confirmed"] != true && job["status"] != "done" {
        return Some("cleanup_unconfirmed".into());
    }
    None
}

/// Primary trajectory first, then trusted family members. One grace window for the entire tree.
pub fn cancel_job_tree(
    dirs: &[&Path],
    expected: &Value,
    timeout: Duration,
) -> StoreResult<CancelReport> {
    cancel(dirs, expected, timeout, None)
}

pub(super) fn cancel(
    dirs: &[&Path],
    expected: &Value,
    timeout: Duration,
    events: Option<&Receiver<WaitEvent>>,
) -> StoreResult<CancelReport> {
    cancel_tree(dirs, expected, timeout, events, true)
}

/// A finishing flow still owns the parent. Pin it on every scan and child commit,
/// but never register a cancellation against the parent itself.
pub fn cancel_descendants(
    dirs: &[&Path],
    expected: &Value,
    timeout: Duration,
) -> StoreResult<CancelReport> {
    cancel_tree(dirs, expected, timeout, None, false)
}

/// Read-only descendant check used by Flow cancel waits. The root itself is never inspected.
pub fn has_running_descendants(dirs: &[&Path], expected: &Value) -> StoreResult<bool> {
    let tree = scan(dirs, expected)?;
    for (_, job) in tree.iter().skip(1) {
        let worker = if job["status"] == "running" || !job["cancel_requested_at"].is_null() {
            worker_check(job)
        } else {
            Check::Unknown
        };
        if blocker(job, worker).is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn cancel_tree(
    dirs: &[&Path],
    expected: &Value,
    timeout: Duration,
    events: Option<&Receiver<WaitEvent>>,
    include_root: bool,
) -> StoreResult<CancelReport> {
    let start = Instant::now();
    let mut requested = vec![];
    let mut pins = HashMap::new();
    let mut parent = expected.clone();
    let run = || -> StoreResult<CancelReport> {
        loop {
            let tree = scan(dirs, &parent)?;
            let mut remaining = vec![];
            let skip = usize::from(!include_root);
            for (index, (dir, job)) in tree.iter().enumerate().skip(skip) {
                let id = text(&job["id"]);
                if let Some((pinned, prior)) = pins.get(id)
                    && (dir != pinned || !same_target(job, prior))
                {
                    return Err(error(ErrorCategory::StaleEvidence));
                }
                let worker = if job["status"] == "running" || !job["cancel_requested_at"].is_null()
                {
                    worker_check(job)
                } else {
                    Check::Unknown
                };
                // Never create a new cancel timestamp for an already-dead/replaced execution.
                let (current, changed) = if job["status"] == "running"
                    && matches!(worker, Check::Dead | Check::Reused)
                {
                    let latest = read_job(dir, id)?;
                    if !same_target(&latest, job) {
                        return Err(error(ErrorCategory::StaleEvidence));
                    }
                    (latest, false)
                } else {
                    register(
                        dir,
                        job,
                        (index > 0).then_some((dirs[0], &parent)),
                        timeout.saturating_sub(start.elapsed()),
                    )?
                };
                if changed {
                    requested.push(id.to_owned());
                }
                if index == 0 {
                    parent = current.clone();
                }
                if let Some(reason) = blocker(&current, worker) {
                    remaining.push(Remaining {
                        id: id.to_owned(),
                        reason,
                    });
                }
                pins.insert(id.to_owned(), (*dir, current));
            }
            if tree.len() != pins.len() + skip {
                return Err(error(ErrorCategory::StaleEvidence));
            }
            let left = timeout.saturating_sub(start.elapsed());
            let pending = !remaining.is_empty()
                && remaining.iter().all(|r| r.reason == "worker_running")
                && !left.is_zero();
            let interrupted = pending
                && matches!(
                    receive(events, left.min(Duration::from_millis(100))),
                    Some(WaitEvent::SigInt | WaitEvent::SigTerm)
                );
            if !pending || interrupted {
                let ok = remaining.is_empty()
                    && (!include_root
                        || parent["status"] == "canceled"
                        || expected["status"] != "running");
                return Ok(CancelReport {
                    ok,
                    interrupted,
                    job: parent,
                    requested: std::mem::take(&mut requested),
                    remaining,
                });
            }
        }
    };
    run().map_err(|mut e| {
        if !requested.is_empty() {
            e.effect = EffectState::Unknown;
        }
        e
    })
}
