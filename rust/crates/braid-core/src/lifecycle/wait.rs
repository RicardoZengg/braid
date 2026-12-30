use super::{CancelReport, DurationSpec, SIGNAL_CANCEL_MS, cancel, error, identity, now, text};
use crate::{
    ErrorCategory, observation, process::IdentityCheckResult, reader::state, store::StoreResult,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    sync::mpsc::{Receiver, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

/// The host subscribes before entering wait. A notification carries no trusted state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitEvent {
    StateChanged,
    SigInt,
    SigTerm,
}

pub struct WaitOptions<'a> {
    pub budget: DurationSpec,
    pub poll: Duration,
    pub events: Option<&'a Receiver<WaitEvent>>,
    pub stall_ms: Option<u64>,
    pub cancel_on_signal: bool,
    /// Additional trusted family directories for signal-triggered Flow cancellation.
    pub siblings: &'a [&'a Path],
    pub fail_fast: bool,
}

impl WaitOptions<'_> {
    pub fn new(budget: DurationSpec) -> Self {
        Self {
            budget,
            poll: Duration::from_millis(200),
            events: None,
            stall_ms: None,
            cancel_on_signal: false,
            siblings: &[],
            fail_fast: false,
        }
    }
}

#[derive(Debug)]
pub struct WaitOutcome {
    pub exit_code: u8,
    pub jobs: Vec<Value>,
    pub early_exit: Option<Value>,
    pub summary: Option<Value>,
    pub cancellation: Option<CancelReport>,
}

pub fn job_exit_code(status: &str) -> u8 {
    match status {
        "done" => 0,
        "running" => 2,
        "error" | "crashed" => 3,
        "canceled" => 4,
        "attention" => 5,
        _ => 1,
    }
}

pub(super) fn artifact(job: &Value, path: &Path) -> Value {
    let Some(data) = fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return Value::Null;
    };
    let seq = |v: &Value| {
        if v["execution_seq"].is_null() {
            Some(1)
        } else {
            v["execution_seq"].as_u64()
        }
    };
    if data.is_object() && seq(&data) == seq(&job["workflow"]) {
        data
    } else {
        Value::Null
    }
}

pub(super) fn worker_check(job: &Value) -> IdentityCheckResult {
    let Some(pid) = job["pid"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
        return IdentityCheckResult::Unknown;
    };
    identity(job, "pid", "worker_identity")
        .unwrap_or(crate::process::ProcessIdentity {
            pid,
            born: None,
            linux_start: None,
        })
        .check()
}

pub(super) struct Entry {
    pub job: Value,
    pub snapshot: Value,
}

impl Entry {
    pub fn read(mut job: Value, at: &str) -> StoreResult<Self> {
        let mut snapshot = Value::Null;
        if job["status"] == "running" {
            let (state, reason) = match worker_check(&job) {
                IdentityCheckResult::Matched => ("matched", "creation_time_matches"),
                IdentityCheckResult::Dead => ("exited", "pid_absent"),
                IdentityCheckResult::Reused => ("reused", "creation_time_changed"),
                IdentityCheckResult::Unknown if job["pid"].is_null() => {
                    ("unknown", "startup_pending")
                }
                IdentityCheckResult::Unknown => ("unknown", "identity_unavailable"),
            };
            let check = json!({"state":state,"reason":reason,"checked_at":at});
            let view = state::inspect_job(&job, &check)?;
            // A live worker can still be committing .status.json -> state.json.
            if job["pid"].is_null() || matches!(state, "exited" | "reused") {
                job.as_object_mut()
                    .unwrap()
                    .extend(view.as_object().unwrap().clone());
            }
            if job["status"] == "running"
                && let Some(file) = job["progress_file"].as_str()
            {
                snapshot = artifact(&job, Path::new(file));
            }
        }
        Ok(Self { job, snapshot })
    }
}

pub(super) fn facts(at: &str, opts: &WaitOptions<'_>) -> Value {
    let mut env = json!({});
    for key in ["BRAID_STALL_WARN_MS", "BRAID_TOOL_STALL_WARN_MS"] {
        if let Ok(value) = std::env::var(key) {
            env[key] = value.into();
        }
    }
    json!({"observed_at":at,"env":env,"stall_ms":opts.stall_ms,"owns_worker":cfg!(windows) && opts.cancel_on_signal})
}

pub(super) fn remaining(start: Instant, opts: &WaitOptions<'_>) -> Duration {
    match opts.budget {
        DurationSpec::Infinite => Duration::MAX,
        DurationSpec::Milliseconds { ms } => {
            Duration::from_millis(ms).saturating_sub(start.elapsed())
        }
    }
}

pub(super) fn wake(opts: &WaitOptions<'_>, left: Duration) -> Option<WaitEvent> {
    let delay = opts.poll.max(Duration::from_millis(1)).min(left);
    receive(opts.events, delay)
}

pub(super) fn receive(events: Option<&Receiver<WaitEvent>>, delay: Duration) -> Option<WaitEvent> {
    if let Some(rx) = events {
        match rx.recv_timeout(delay) {
            Ok(event) => return Some(event),
            Err(RecvTimeoutError::Timeout) => return None,
            Err(RecvTimeoutError::Disconnected) => {}
        }
    }
    thread::sleep(delay);
    None
}

pub(super) fn read_job(dir: &Path, id: &str) -> StoreResult<Value> {
    let mut state = state::load_state(dir)?;
    let jobs = state["jobs"].as_array_mut().unwrap();
    if id.is_empty() {
        return jobs.pop().ok_or(error(ErrorCategory::NotFound));
    }
    let mut found = jobs.iter_mut().filter(|j| j["id"] == id);
    let job = found.next().ok_or(error(ErrorCategory::NotFound))?;
    if found.next().is_some() {
        return Err(error(ErrorCategory::CorruptState));
    }
    Ok(job.take())
}

pub fn wait_for_job(dir: &Path, id: &str, opts: &WaitOptions<'_>) -> StoreResult<WaitOutcome> {
    let initial = read_job(dir, id)?;
    let start = Instant::now();
    let mut job = initial.clone();
    let mut approval = None;
    loop {
        let at = now();
        let Entry {
            job: current,
            snapshot,
        } = Entry::read(job, &at)?;
        let mut left = remaining(start, opts);
        let mut early = Value::Null;
        if current["status"] == "running" && !left.is_zero() {
            if current["workflow"]["phase"] == "waiting_approval" {
                let elapsed = approval.get_or_insert_with(Instant::now).elapsed();
                left = left
                    .min(Duration::from_secs(5).saturating_sub(elapsed))
                    .min(Duration::from_millis(25));
            } else {
                approval = None;
                early = observation::wait_early_exit(&current, &snapshot, &facts(&at, opts));
            }
        }
        if current["status"] != "running" || left.is_zero() || !early.is_null() {
            return Ok(WaitOutcome {
                exit_code: if early.is_null() {
                    job_exit_code(text(&current["status"]))
                } else {
                    5
                },
                jobs: vec![current],
                early_exit: (!early.is_null()).then_some(early),
                summary: None,
                cancellation: None,
            });
        }
        let event = wake(opts, left);
        if opts.cancel_on_signal && matches!(event, Some(WaitEvent::SigInt | WaitEvent::SigTerm)) {
            let mut dirs = vec![dir];
            dirs.extend(opts.siblings.iter().copied().filter(|d| *d != dir));
            let report = cancel::cancel(
                &dirs,
                &initial,
                Duration::from_millis(SIGNAL_CANCEL_MS),
                opts.events,
            )?;
            // A second signal interrupts the caller (4), but does not certify cleanup.
            let code = if report.interrupted {
                4
            } else if !report.ok && matches!(text(&report.job["status"]), "done" | "canceled") {
                3
            } else {
                job_exit_code(text(&report.job["status"]))
            };
            return Ok(WaitOutcome {
                exit_code: code,
                jobs: vec![report.job.clone()],
                early_exit: None,
                summary: None,
                cancellation: Some(report),
            });
        }
        job = read_job(dir, text(&initial["id"]))?;
    }
}
