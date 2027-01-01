//! Steer is a claim on a specific execution, not just a request to resume a session.
use super::{dispatch, lifecycle};
use crate::{Args, CliResult, epoch, new_id, paths, root, sha256, timestamp, timestamp_at};
use braid_core::{
    ErrorCategory,
    dispatch::{Scope, continue_job, execution_id, preview_steer},
    lifecycle::{CANCEL_GRACE_MS, cancel_job_tree, parse_valid_send_timeout},
    lock,
    process::{IdentityCheckResult, ProcessIdentity},
    reader::{policy, workspace::Workspace},
    store::{
        claims::{self, Steer},
        jobs,
    },
};
use braid_runtime::{drivers, targets};
use serde_json::{Value, json};
use std::{
    fs,
    hash::{BuildHasher, RandomState},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn operation_id() -> String {
    let seed = RandomState::new();
    let high = seed.hash_one(0u8);
    let low = seed.hash_one(1u8);
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        high >> 32,
        (high >> 16) & 0xffff,
        high & 0xfff,
        0x8000 | ((low >> 48) & 0x3fff),
        low & 0xffff_ffff_ffff
    )
}

fn worker_started(path: &Path, child: &str) -> bool {
    let Some(mut file) = fs::File::open(path).ok() else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let mut buf = Vec::new();
    let prefix = format!("[braid] worker started {child} pid=");
    meta.is_file()
        && file
            .seek(SeekFrom::Start(meta.len().saturating_sub(8192)))
            .is_ok()
        && file.take(8192).read_to_end(&mut buf).is_ok()
        && String::from_utf8_lossy(&buf).lines().any(|line| {
            line.strip_prefix(&prefix)
                .is_some_and(|s| s.parse::<u32>().is_ok())
        })
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && !id.starts_with('-')
        && id != "."
        && !id.contains("..")
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:@-".contains(&c))
}

fn denied(reason: &str, origin: &Value) -> Value {
    let mut out = json!({"ok":false,"reason":reason,"method":null,"interrupts":false});
    if let Some(fields) = origin.as_object() {
        out.as_object_mut().unwrap().extend(fields.clone());
    }
    out
}

fn owner(job: &Value) -> String {
    let field = |root: &str, fallback: &str| {
        job["root_caller"][root]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| job[fallback].as_str())
            .unwrap_or_default()
            .trim()
    };
    let host = policy::normalize_host_id(field("host", "caller_host"));
    let session = field("session_id", "caller_session_id");
    sha256(
        json!([host, (!session.is_empty()).then_some(session)])
            .to_string()
            .as_bytes(),
    )
}

struct Source {
    root: PathBuf,
    dirs: Vec<PathBuf>,
    state: Value,
    index: usize,
    origin: Value,
    others: Vec<Value>,
}

impl Source {
    fn job(&self) -> &Value {
        &self.state["jobs"][self.index]
    }

    // Resolve the selector *within* the authorized family. Never construct a path from --trajectory.
    fn read(a: &Args, q: &Value) -> Result<Self, &'static str> {
        let home = paths(a).home;
        let cwd = root().map_err(|_| "state_unavailable")?;
        let open =
            |root: &Path| Workspace::open(&home, root, None).map_err(|_| "state_unavailable");
        let family = open(&cwd)?
            .resolve_family_trajectories()
            .map_err(|_| "state_unavailable")?;
        let mut found = None;
        let mut others = vec![];
        let mut dirs = vec![];
        for entry in family {
            let dir = entry.trajectory_dir;
            let root = entry.workspace_root;
            if dir.is_symlink()
                || dir.join("state.json").is_symlink()
                || dir.join("jobs").is_symlink()
            {
                return Err("workspace_mismatch");
            }
            let state = open(&root)?.load_state().map_err(|e| match e.category {
                ErrorCategory::Unauthorized => "workspace_mismatch",
                _ => "state_unavailable",
            })?;
            let trajectory = dir
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or("workspace_mismatch")?;
            let mut matches = rows(&state["jobs"]).iter().enumerate().filter(|(_, j)| {
                j["id"] == q["jobId"]
                    && (q["trajectoryId"].is_null() || q["trajectoryId"] == trajectory)
            });
            if let Some((index, job)) = matches.next() {
                if found.is_some() || matches.next().is_some() {
                    return Err("ambiguous_job");
                }
                let origin = json!({"trajectory_id":trajectory, "job_id":job["id"],
                    "execution_id":execution_id(job), "workspace":root.file_name().and_then(|s| s.to_str())});
                found = Some((root, state, index, origin));
                dirs.insert(0, dir);
            } else {
                others.extend_from_slice(rows(&state["jobs"]));
                dirs.push(dir);
            }
        }
        let (root, state, index, origin) = found.ok_or("not_found")?;
        Ok(Self {
            root,
            dirs,
            state,
            index,
            origin,
            others,
        })
    }

    fn scope(&self, a: &Args) -> Result<Scope, &'static str> {
        let job = self.job();
        let target = text(&job["target"]);
        if !drivers::is_valid_target(target) {
            return Err("unsupported_target");
        }
        let mut scope = dispatch::scope(a, &self.root).map_err(|_| "config_unavailable")?;
        if !policy::is_agent_enabled(&scope.config.config, target) {
            return Err("target_disabled");
        }
        if !targets::resolve_target_binary(target)
            .is_some_and(|p| targets::is_executable_file(Path::new(&p), true))
        {
            return Err("binary_unavailable");
        }
        if !job["readonly"].is_boolean()
            || !matches!(text(&job["permissions"]), "restricted" | "unrestricted")
            || (job["permissions"] == "unrestricted"
                && policy::effective_permissions(&scope.config.config, target, false, false)
                    == "restricted")
        {
            return Err("permission_denied");
        }
        if parse_valid_send_timeout(&job["timeout"], "none").is_err() {
            return Err("invalid_timeout");
        }
        if !Path::new(text(&job["cwd"])).is_dir() {
            return Err("cwd_unavailable");
        }
        let facts = &mut scope.facts;
        if !job["worktree_path"].is_null() && facts["worktreeMatch"] != true {
            return Err("worktree_mismatch");
        }
        if !job["branch"].is_null() && job["branch"] != facts["branch"] {
            return Err("branch_changed");
        }
        if target == "dsh"
            && drivers::try_resolve_dsh_session_isolation(
                &self.root,
                job["conversation_id"].as_str(),
                job["dsh_session_isolated"].as_bool(),
            )
            .is_err()
        {
            return Err("missing_session");
        }
        facts["canSteer"] = true.into();
        facts["familyJobs"] = json!(self.others);
        facts["prior"] = job.clone();
        // A CLI operator may be correcting a job launched in another host session.
        facts["host"] = Value::Null;
        facts["sessionId"] = Value::Null;
        Ok(scope)
    }

    fn successor(&self, id: &Value) -> Value {
        let mut out = denied("successor_exists", &self.origin);
        if valid_id(text(id)) {
            out["successor_job_id"] = id.clone();
        }
        out
    }

    fn history(&self, q: &Value, lookup: bool) -> Option<Value> {
        let receipts = &self.state["steer_receipts"];
        if !receipts.is_null() && !receipts.is_array() {
            return Some(denied("state_unavailable", &Value::Null));
        }
        let mut prior = None;
        let mut busy = None;
        for row in rows(receipts) {
            if !valid_id(text(&row["job_id"])) {
                return Some(denied("operation_unverified", &Value::Null));
            }
            if row["job_id"] != q["jobId"] {
                continue;
            }
            let id = text(&row["execution_id"]);
            if row["trajectory_id"] != self.origin["trajectory_id"]
                || id.len() != 64
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                || !valid_id(text(&row["operation_id"]))
            {
                return Some(denied("operation_unverified", &self.origin));
            }
            if row["operation_id"] == q["operationId"]
                && (q["executionId"].is_null() || q["executionId"] == id)
            {
                if prior.replace(row).is_some() {
                    return Some(denied("ambiguous_operation", &Value::Null));
                }
            } else if self.origin["execution_id"] == id && !released(row) {
                busy = Some(row);
            }
        }
        if let Some(row) = prior {
            if row["owner_id"] != owner(self.job()) {
                return Some(denied("forbidden", &Value::Null));
            }
            if !lookup && row["prompt_digest"] != sha256(q["prompt"].to_string().as_bytes()) {
                return Some(denied("operation_conflict", &self.origin));
            }
            return Some(self.receipt(row));
        }
        if lookup {
            return Some(denied("receipt_not_found", &Value::Null));
        }
        if !q["executionId"].is_null() && self.origin["execution_id"] != q["executionId"] {
            return Some(denied("stale_execution", &self.origin));
        }
        busy.map(|row| {
            if row["owner_id"] != owner(self.job()) {
                denied("forbidden", &Value::Null)
            } else if row["progress"] == "continued" {
                self.successor(&row["continued_job_id"])
            } else {
                denied("operation_busy", &self.origin)
            }
        })
    }

    fn receipt(&self, row: &Value) -> Value {
        // Only publish the bounded receipt view. In particular, never serialize the prompt digest.
        let mut view = json!({"trajectory_id":row["trajectory_id"],"execution_id":row["execution_id"],
            "job_id":row["job_id"],"operation_id":row["operation_id"],"method":null,"progress":null,
            "reason":null,"updated_at":date(&row["updated_at"]),"continued_job_id":null});
        if matches!(
            text(&row["method"]),
            "native" | "continue" | "cancel_continue"
        ) {
            view["method"] = row["method"].clone();
        }
        let phase = text(&row["progress"]);
        if matches!(
            phase,
            "registered"
                | "waiting_exit"
                | "verifying"
                | "injected"
                | "continued"
                | "stopped"
                | "unknown"
        ) {
            view["progress"] = phase.into();
        }
        let reason = text(&row["reason"]);
        if reason.len() <= 64
            && reason.starts_with(|c: char| c.is_ascii_lowercase())
            && reason
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        {
            view["reason"] = reason.into();
        }
        if phase == "continued" && valid_id(text(&row["continued_job_id"])) {
            view["continued_job_id"] = row["continued_job_id"].clone();
        }
        if matches!(
            text(&row["original_status"]),
            "running" | "done" | "error" | "crashed" | "attention" | "canceled"
        ) {
            view["original_status"] = row["original_status"].clone();
        }
        if let Some(at) = date(&row["exit_verified_at"]) {
            view["exit_verified_at"] = at.into();
        }
        if released(row) {
            view["can_retry"] = true.into();
        }
        if matches!(
            phase,
            "registered" | "waiting_exit" | "verifying" | "unknown"
        ) {
            self.recover(row, &mut view);
        }
        json!({"ok":true,"claimed":false,"receipt":view})
    }

    fn recover(&self, row: &Value, view: &mut Value) {
        let child = text(&row["reserved_job_id"]);
        let matches = |j: &Value| {
            j["continued_from"] == row["job_id"]
                && j["steer_operation_id"] == row["operation_id"]
                && j["steer_execution_id"] == row["execution_id"]
        };
        if valid_id(child) {
            let mut jobs = rows(&self.state["jobs"])
                .iter()
                .filter(|j| j["id"] == child || matches(j));
            if let Some(j) = jobs.next()
                && jobs.next().is_none()
                && j["id"] == child
                && matches(j)
                && owner(j) == row["owner_id"]
            {
                view["progress"] = "continued".into();
                view["continued_job_id"] = child.into();
                view["reason"] = Value::Null;
                return;
            }
        }
        if view["progress"] != "unknown"
            && let Some(pid) = row["dispatcher_pid"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
            && (matches!(ProcessIdentity::probe(pid), Ok(None))
                || serde_json::from_value::<ProcessIdentity>(row["dispatcher_identity"].clone())
                    .is_ok_and(|p| p.pid == pid && p.check() == IdentityCheckResult::Reused))
        {
            view["progress"] = "unknown".into();
            view["reason"] = if child.is_empty() {
                "dispatcher_interrupted"
            } else {
                "launch_unverified"
            }
            .into();
        }
        if view["progress"] != "unknown" {
            return;
        }
        if valid_id(child) && !child.contains(':') {
            view["launch_evidence"] = "unverified".into();
            let jobs = self.dirs[0].join("jobs");
            let spec = jobs.join(format!("{child}.spec.json"));
            if !spec.is_symlink()
                && let Ok(bytes) = fs::read(spec)
                && let Ok(data) = serde_json::from_slice::<Value>(&bytes)
                && data["id"] == child
                && matches(&data)
            {
                view["launch_evidence"] = "spec_only".into();
                let log = jobs.join(format!("{child}.log"));
                if !log.is_symlink() && log.is_file() && worker_started(&log, child) {
                    view["launch_evidence"] = "worker_started".into();
                }
            }
        }
    }

    fn preview(&self, a: &Args, q: &Value) -> Value {
        let job = self.job();
        let deny = |reason| denied(reason, &self.origin);
        if job["reason"] == "waiting_approval" || job["workflow"]["phase"] == "waiting_approval" {
            return deny("waiting_approval");
        }
        if job["target"] == "flow"
            || ["workflow", "workflow_task", "flow_id", "flow_stage"]
                .iter()
                .any(|k| !job[k].is_null())
        {
            let mut out = deny("flow_managed");
            if let Some(parent) = [
                &job["flow_id"],
                &job["workflow_task"]["flow_id"],
                &job["parent_job_id"],
            ]
            .into_iter()
            .find(|p| valid_id(text(p)) && **p != job["id"])
            {
                out["parent_job_id"] = parent.clone();
            }
            return out;
        }
        let scope = match self.scope(a) {
            Ok(s) => s,
            Err(e) => return deny(e),
        };
        if !job["started_at"].is_string() || job["status"] == "queued" {
            return deny("execution_unknown");
        }
        if job["target_pid"].is_null()
            && (!job["target_identity"].is_null()
                || (!job["execution_started_at"].is_null() && job["reason"] != "launch_error"))
            || (!job["target_identity"].is_null()
                && job["target_identity"]["pid"] != job["target_pid"])
        {
            return deny("target_unverified");
        }
        if let Some(j) = rows(&self.state["jobs"])
            .iter()
            .find(|j| j["continued_from"] == job["id"] || j["restarted_from"] == job["id"])
        {
            return self.successor(&j["id"]);
        }
        if rows(&self.state["pending_followups"])
            .iter()
            .any(|r| r["job_id"] == job["id"] && r["execution_id"] == self.origin["execution_id"])
        {
            return deny("operation_busy");
        }
        if !job["conversation_id"].is_null()
            && rows(&self.state["jobs"])
                .iter()
                .chain(&self.others)
                .any(|j| {
                    !std::ptr::eq(j, job)
                        && j["target"] == job["target"]
                        && j["conversation_id"] == job["conversation_id"]
                        && j["status"] == "running"
                })
        {
            return deny("session_busy");
        }
        if job["status"] == "running" {
            let spec = self.dirs[0]
                .join("jobs")
                .join(format!("{}.spec.json", text(&job["id"])));
            if !job["cancel_requested_at"].is_null() || spec.with_added_extension("cancel").exists()
            {
                return deny("cancel_pending");
            }
            match text(&lifecycle::worker_check(job)["state"]) {
                "matched" if job["worker_started_at"].is_string() => (),
                "reused" => return deny("pid_reused"),
                "exited" => return deny("stale_execution"),
                _ => return deny("worker_unverified"),
            }
            if !spec.is_file()
                || spec.is_symlink()
                || job["spec_file"].as_str().map(Path::new) != Some(&spec)
            {
                return deny("cancel_unavailable");
            }
        }
        if !valid_id(text(&job["conversation_id"])) {
            return deny("missing_session");
        }
        preview_steer(&scope, q).unwrap_or_else(|err| {
            deny(match err.category {
                ErrorCategory::Unauthorized => "forbidden",
                ErrorCategory::CapabilityUnavailable => "resume_unsupported",
                ErrorCategory::CorruptState => "state_unavailable",
                ErrorCategory::InvalidInput => "invalid_model",
                _ => "stale_execution",
            })
        })
    }
}

fn date(raw: &Value) -> Option<String> {
    Some(timestamp_at(u64::try_from(epoch(raw)?).ok()?))
}

pub(super) fn released(row: &Value) -> bool {
    row["progress"] == "stopped"
        && row["no_effect"] == true
        && row["continued_job_id"].is_null()
        && row["reserved_job_id"].is_null()
}

pub(super) fn same_source(before: &Value, after: &Value) -> bool {
    jobs::same_worker(before, after)
        && owner(before) == owner(after)
        && [
            "target",
            "conversation_id",
            "readonly",
            "permissions",
            "cwd",
            "branch",
            "model",
            "effort",
            "raw",
            "timeout",
            "stall_timeout",
            "verify_cmd",
            "thread_id",
            "worktree_name",
            "worktree_path",
            "worktree_branch",
            "worktree_base_commit",
            "parent_job_id",
            "dsh_session_isolated",
            "execution_started_at",
            "target_pid",
            "target_identity",
        ]
        .iter()
        .all(|k| before[k] == after[k])
}

// These JS receipt fields are not part of the core's state transitions. Bind them under
// the same lock, before launch; a reservation or a spec is never proof of continuation.
fn evidence(source: &Source, expected: &Value, stop: Option<&str>) -> CliResult<()> {
    lock::update_trajectory_state(&source.dirs[0], Default::default(), |raw| {
        let Some(job) = rows(&raw["jobs"])
            .iter()
            .find(|j| j["id"] == expected["job_id"])
        else {
            return Ok(None);
        };
        if !same_source(source.job(), job) || execution_id(job) != expected["execution_id"] {
            return Ok(None);
        }
        let status = job["status"].clone();
        let Some(row) = raw["steer_receipts"]
            .as_array_mut()
            .and_then(|rs| rs.iter_mut().find(|r| *r == expected))
        else {
            return Ok(None);
        };
        if status != "running" {
            row["original_status"] = status;
        }
        if let Some(reason) = stop {
            row["progress"] = "stopped".into();
            row["reason"] = reason.into();
            row["no_effect"] = (row["method"] == "continue").into();
        } else {
            row["exit_verified_at"] = timestamp().into();
        }
        row["updated_at"] = timestamp().into();
        Ok(Some(()))
    })?
    .ok_or("Steer operation changed")?;
    Ok(())
}

fn resume(a: &Args, q: &Value, source: &Source, plan: &Value) -> CliResult<()> {
    let op = text(&q["operationId"]);
    let job = source.job();
    let dir = &source.dirs[0];
    let advance = |step| claims::settle_steer(dir, job, op, step, &timestamp());
    let interrupt = plan["interrupts"] == true;
    if interrupt {
        let waiting = advance(Steer::WaitingExit)?;
        let dirs: Vec<&Path> = source.dirs.iter().map(PathBuf::as_path).collect();
        let report = cancel_job_tree(&dirs, job, Duration::from_millis(CANCEL_GRACE_MS))?;
        if report.job["tree_cleanup"]["confirmed"] != true {
            return evidence(source, &waiting, Some("cleanup_unconfirmed"));
        }
        if !report.ok || !report.requested.iter().any(|id| *id == job["id"]) {
            return evidence(source, &waiting, Some("exit_unverified"));
        }
    }
    let verifying = advance(Steer::Verifying)?;
    let stop = |reason| evidence(source, &verifying, Some(reason));
    let fresh = Source::read(a, q)?;
    let prior = fresh.job();
    if !same_source(job, prior)
        || (interrupt
            && (prior["status"] != "canceled" || prior["tree_cleanup"]["confirmed"] != true))
    {
        return stop("source_changed");
    }
    if fresh.dirs.iter().any(|d| !source.dirs.contains(d)) {
        return stop("family_changed");
    }
    let scope = match fresh.scope(a) {
        Ok(s) => s,
        Err(reason) => return stop(reason),
    };
    let child = format!("{}-{}", text(&job["target"]), new_id());
    let req = json!({"id":job["id"],"prompt":q["prompt"]});
    let Ok(plan) = continue_job(&scope, &req, &child) else {
        return stop("exit_unverified");
    };
    evidence(&fresh, &verifying, None)?;
    claims::settle_steer(dir, prior, op, Steer::Reserve(&child), &timestamp())?;
    dispatch::launch_steer(&scope, plan, prior, op)?;
    Ok(())
}

fn steer(a: &Args, mut q: Value) -> Value {
    if !valid_id(text(&q["jobId"]))
        || !valid_id(text(&q["operationId"]))
        || q.get("executionId").is_some_and(|v| !valid_id(text(v)))
        || q.get("trajectoryId").is_some_and(|v| {
            let id = text(v);
            id.len() > 161
                || !id.starts_with(|c: char| c.is_ascii_alphanumeric())
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return denied("invalid_id", &Value::Null);
    }
    let source = match Source::read(a, &q) {
        Ok(s) => s,
        Err(e) => return denied(e, &Value::Null),
    };
    let op = text(&q["operationId"]).to_owned();
    if let Some(mut result) = source.history(&q, a.flag("receipt")) {
        if result["ok"] == true && !a.flag("receipt") {
            if a.flag("dryRun") {
                let mut exists = denied("operation_exists", &source.origin);
                exists["receipt"] = result["receipt"].take();
                return exists;
            }
            eprintln!("[braid] steer operation_id={op}");
        }
        return result;
    }
    q["executionId"] = source.origin["execution_id"].clone();
    q["trajectoryId"] = source.origin["trajectory_id"].clone();
    let plan = source.preview(a, &q);
    if a.flag("dryRun") {
        return plan;
    }
    let reread = || Source::read(a, &q).ok().and_then(|s| s.history(&q, false));
    if plan["ok"] != true {
        return reread().unwrap_or(plan);
    }
    let notice = if plan["interrupts"] == true {
        " (interrupt and resume after verified exit)"
    } else {
        ""
    };
    eprintln!("[braid] steer operation_id={op}{notice}");
    let dir = &source.dirs[0];
    let job = source.job();
    let claim = claims::claim_steer(
        dir,
        job,
        &op,
        text(&plan["method"]),
        text(&q["prompt"]),
        &timestamp(),
    );
    let Ok(claim) = claim else {
        return reread().unwrap_or_else(|| denied("stale_execution", &source.origin));
    };
    if !claim.claimed {
        return source.receipt(&claim.receipt);
    }
    if resume(a, &q, &source, &plan).is_err() {
        // Once claimed, a failed launch may already have escaped. Never issue it again.
        let _ = claims::settle_steer(dir, job, &op, Steer::Unknown, &timestamp());
    }
    let mut result = reread().unwrap_or_else(|| denied("state_unavailable", &Value::Null));
    if result["ok"] == true {
        result["claimed"] = true.into();
    }
    result
}

pub fn run(a: &Args) -> CliResult {
    if a.pos.len() != 1
        || a.opts.as_object().is_none_or(|opts| {
            opts.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "operationId"
                        | "executionId"
                        | "trajectory"
                        | "receipt"
                        | "json"
                        | "dryRun"
                        | "prompt"
                        | "promptFile"
                        | "stdin"
                )
            })
        })
    {
        return Err("steer requires <job-id> and does not accept launch overrides".into());
    }
    let mut q = json!({"jobId":a.pos[0],"operationId":a.get("operationId").map(str::to_owned).unwrap_or_else(operation_id)});
    if let Some(id) = a.opts.get("trajectory") {
        q["trajectoryId"] = id.clone();
    }
    if let Some(id) = a.opts.get("executionId") {
        q["executionId"] = id.clone();
    }
    if a.flag("receipt") {
        if a.get("operationId").is_none_or(str::is_empty)
            || a.flag("dryRun")
            || a.flag("stdin")
            || a.get("prompt").is_some()
            || a.get("promptFile").is_some()
        {
            return Err("steer --receipt requires --operation-id <id> and no prompt".into());
        }
    } else {
        q["prompt"] = a.prompt()?.into();
    }
    let result = steer(a, q);
    let receipt = &result["receipt"];
    if a.flag("json") {
        println!("{result}");
    } else if result["ok"] != true {
        let suffix = result["successor_job_id"]
            .as_str()
            .map(|s| format!(": {s}"))
            .unwrap_or_default();
        eprintln!("braid steer: {}{suffix}", text(&result["reason"]));
    } else if receipt.is_object() {
        let reason = receipt["reason"]
            .as_str()
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        let next = receipt["continued_job_id"]
            .as_str()
            .map(|s| format!(" → {s}"))
            .unwrap_or_default();
        println!(
            "{} {}: {}{reason}{next}",
            text(&receipt["operation_id"]),
            text(&receipt["method"]),
            text(&receipt["progress"])
        );
    } else {
        println!(
            "{}: {} (execution {})",
            text(&result["job_id"]),
            text(&result["method"]),
            text(&result["execution_id"])
        );
    }
    Ok(if result["ok"] != true {
        1
    } else if !a.flag("receipt") && receipt.is_object() {
        match text(&receipt["progress"]) {
            "injected" | "continued" => 0,
            "stopped" => 3,
            _ => 2,
        }
    } else {
        0
    })
}
