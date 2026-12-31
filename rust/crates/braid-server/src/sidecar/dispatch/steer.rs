//! Read/replay is deliberately independent of the launch preflight: the target
//! or its original checkout may have disappeared since the operation ran.
use super::super::{digest::hash, iso_time, time::epoch};
use super::{
    Control, Failure, MAX_CONTROL_PROMPT_BYTES, Reply, home, id, read_state, scope, start, text,
};
use braid_core::{
    CoreError, ErrorCategory,
    dispatch::{self, Scope},
    process::{IdentityCheckResult, ProcessIdentity},
    reader::{policy, workspace},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

fn valid(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 160
        && !id.starts_with('-')
        && id != "."
        && !id.contains("..")
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:@-".contains(&c))
}

fn denied(reason: &str) -> Failure {
    (
        if reason == "forbidden" { 403 } else { 409 },
        json!({"ok":false,"reason":reason,"interrupts":false,"method":null}),
    )
}

fn error(err: CoreError) -> Failure {
    denied(match err.category {
        ErrorCategory::Unauthorized => "forbidden",
        ErrorCategory::CapabilityUnavailable => "resume_unsupported",
        ErrorCategory::CorruptState => "state_unavailable",
        ErrorCategory::InvalidInput => "invalid_model",
        _ => "stale_execution",
    })
}

fn owner(job: &Value) -> (Option<String>, Option<&str>) {
    let field = |name: &str, fallback: &str| {
        job["root_caller"][name]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&job[fallback]))
            .trim()
    };
    let session = field("session_id", "caller_session_id");
    (
        policy::normalize_host_id(field("host", "caller_host")),
        (!session.is_empty()).then_some(session),
    )
}

fn owner_id(job: &Value) -> String {
    hash(json!(owner(job)).to_string().as_bytes())
}

fn authorized(ctx: &Control, job: &Value) -> bool {
    let (host, sid) = owner(job);
    host.as_deref() == Some(ctx.host)
        && ctx
            .session
            .as_deref()
            .is_none_or(|s| s.is_empty() || Some(s) == sid)
}

fn request(ctx: &Control) -> Reply {
    let p = &ctx.payload;
    let job = if p["id"].is_null() {
        &p["jobId"]
    } else {
        &p["id"]
    };
    if !valid(text(job))
        || !valid(text(&p["operationId"]))
        || (p.get("executionId").is_some() && !valid(text(&p["executionId"])))
    {
        return Err(denied("invalid_id"));
    }
    if !p["trajectoryId"].is_string() || !p["executionId"].is_string() {
        return Err(denied("selection_required"));
    }
    if ctx.action != "steer:receipt" {
        let prompt = text(&p["prompt"]);
        if prompt.trim().is_empty() {
            return Err(denied("invalid_prompt"));
        }
        if prompt.len() > MAX_CONTROL_PROMPT_BYTES {
            return Err(denied("prompt_too_long"));
        }
    }
    Ok(
        json!({"jobId":job,"operationId":p["operationId"],"executionId":p["executionId"],"trajectoryId":p["trajectoryId"],"prompt":p["prompt"],"confirmedWorkerId":p["confirmedWorkerId"],"previewId":p["previewId"]}),
    )
}

fn resolve(ctx: &Control, q: &Value) -> Result<(PathBuf, PathBuf), Failure> {
    let mismatch = || denied("workspace_mismatch");
    let root = workspace::repo_root(&ctx.workspace, None).map_err(|_| mismatch())?;
    let name = text(&q["trajectoryId"]);
    let selected = |dir: &Path| dir.file_name().and_then(|s| s.to_str()) == Some(name);
    if let Some(dir) = &ctx.pinned {
        if ctx.action != "steer:receipt" || !selected(dir) {
            return Err(mismatch());
        }
        if workspace::workspace_trajectory_dir(&home(), &root).as_ref() == Ok(dir) {
            return Ok((root, dir.clone()));
        }
    }
    let entries = workspace::Workspace::open(&home(), &root, None)
        .and_then(|w| w.resolve_family_trajectories())
        .map_err(|_| denied("state_unavailable"))?;
    let entry = entries
        .into_iter()
        .find(|e| selected(&e.trajectory_dir))
        .ok_or_else(mismatch)?;
    Ok((entry.workspace_root, entry.trajectory_dir))
}

fn released(r: &Value) -> bool {
    r["progress"] == "stopped"
        && r["no_effect"] == true
        && r["continued_job_id"].is_null()
        && r["reserved_job_id"].is_null()
}

fn history<'a>(
    state: &'a Value,
    job: &Value,
    q: &Value,
    lookup: bool,
) -> Result<Option<&'a Value>, Failure> {
    let rows = &state["steer_receipts"];
    if !rows.is_null() && !rows.is_array() {
        return Err(denied("state_unavailable"));
    }
    let current = dispatch::execution_id(job);
    let mut prior = None;
    let mut busy = None;
    for row in rows.as_array().into_iter().flatten() {
        if !valid(text(&row["job_id"])) {
            return Err(denied("operation_unverified"));
        }
        if row["job_id"] != job["id"] {
            continue;
        }
        let execution = text(&row["execution_id"]);
        if row["trajectory_id"] != q["trajectoryId"]
            || execution.len() != 64
            || !execution
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || !valid(text(&row["operation_id"]))
        {
            return Err(denied("operation_unverified"));
        }
        if row["operation_id"] == q["operationId"] && row["execution_id"] == q["executionId"] {
            if prior.replace(row).is_some() {
                return Err(denied("ambiguous_operation"));
            }
        } else if execution == current && !released(row) {
            busy = Some(row);
        }
    }
    if let Some(row) = prior {
        if row["owner_id"] != owner_id(job) {
            return Err(denied("forbidden"));
        }
        if !lookup && row["prompt_digest"] != hash(q["prompt"].to_string().as_bytes()) {
            return Err(denied("operation_conflict"));
        }
        return Ok(Some(row));
    }
    if lookup {
        return Err(denied("receipt_not_found"));
    }
    if q["executionId"] != current {
        return Err(denied("stale_execution"));
    }
    if let Some(row) = busy {
        if row["owner_id"] != owner_id(job) {
            return Err(denied("forbidden"));
        }
        if row["progress"] == "continued" && valid(text(&row["continued_job_id"])) {
            let mut err = denied("successor_exists");
            err.1["successor_job_id"] = row["continued_job_id"].clone();
            return Err(err);
        }
        return Err(denied("operation_busy"));
    }
    Ok(None)
}

fn worker_started(path: &Path, child: &str) -> bool {
    let Ok(mut log) = fs::File::open(path) else {
        return false;
    };
    let size = log.metadata().map_or(0, |m| m.len());
    let mut buf = Vec::new();
    if log
        .seek(SeekFrom::Start(size.saturating_sub(65536)))
        .is_err()
        || log.take(65536).read_to_end(&mut buf).is_err()
    {
        return false;
    }
    let prefix = format!("[braid] worker started {child} pid=");
    String::from_utf8_lossy(&buf).lines().any(|s| {
        s.strip_prefix(&prefix)
            .is_some_and(|pid| pid.parse::<u32>().is_ok())
    })
}

// A reservation or a spec alone is not proof of successful continuation.
fn recover(row: &Value, state: &Value, dir: &Path, view: &mut Value) {
    let child = text(&row["reserved_job_id"]);
    let matches = |v: &Value| {
        v["continued_from"] == row["job_id"]
            && v["steer_operation_id"] == row["operation_id"]
            && v["steer_execution_id"] == row["execution_id"]
    };
    if valid(child) {
        let mut jobs = state["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v["id"] == child || matches(v));
        if let Some(job) = jobs.next()
            && jobs.next().is_none()
            && job["id"] == child
            && matches(job)
            && row["owner_id"] == owner_id(job)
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
    if view["progress"] == "unknown" && valid(child) && !child.contains(':') {
        view["launch_evidence"] = "unverified".into();
        let jobs = dir.join("jobs");
        let spec = jobs.join(format!("{child}.spec.json"));
        if !jobs.is_symlink()
            && !spec.is_symlink()
            && spec.is_file()
            && let Ok(bytes) = fs::read(&spec)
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

fn receipt(row: &Value, state: &Value, dir: &Path) -> Value {
    let mut out = json!({"job_id":row["job_id"],"trajectory_id":row["trajectory_id"],"execution_id":row["execution_id"],"operation_id":row["operation_id"],"updated_at":null,"method":null,"progress":null,"reason":null,"continued_job_id":null});
    for k in ["updated_at", "exit_verified_at"] {
        if let Some(t) = epoch(&row[k]) {
            out[k] = iso_time(t).into();
        }
    }
    if matches!(
        text(&row["method"]),
        "native" | "cancel_continue" | "continue"
    ) {
        out["method"] = row["method"].clone();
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
        out["progress"] = phase.into();
    }
    if phase == "continued" && valid(text(&row["continued_job_id"])) {
        out["continued_job_id"] = row["continued_job_id"].clone();
    }
    let reason = text(&row["reason"]);
    if reason.len() <= 64
        && reason.starts_with(|c: char| c.is_ascii_lowercase())
        && reason
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        out["reason"] = reason.into();
    }
    if matches!(
        text(&row["original_status"]),
        "running" | "done" | "error" | "crashed" | "attention" | "canceled"
    ) {
        out["original_status"] = row["original_status"].clone();
    }
    if released(row) {
        out["can_retry"] = true.into();
    }
    if matches!(
        phase,
        "registered" | "waiting_exit" | "verifying" | "unknown"
    ) {
        recover(row, state, dir, &mut out);
    }
    out
}

fn preflight(
    ctx: &Control,
    root: &Path,
    job: &Value,
    state: &Value,
    q: &Value,
) -> Result<Scope, Failure> {
    if job["reason"] == "waiting_approval" || job["workflow"]["phase"] == "waiting_approval" {
        return Err(denied("waiting_approval"));
    }
    if job["target"] == "flow"
        || ["workflow", "flow_id", "workflow_task", "flow_stage"]
            .iter()
            .any(|k| !job[k].is_null())
    {
        return Err(denied("flow_managed"));
    }
    let target = text(&job["target"]);
    if !braid_runtime::drivers::is_valid_target(target) {
        return Err(denied("unsupported_target"));
    }
    let mut scope = scope(ctx, root, target, job).map_err(|_| denied("config_unavailable"))?;
    if !policy::is_agent_enabled(&scope.config.config, target) {
        return Err(denied("target_disabled"));
    }
    if scope.facts["binary"].is_null() {
        return Err(denied("binary_unavailable"));
    }
    if !job["worktree_path"].is_null() && scope.facts["worktreeMatch"] != true {
        return Err(denied("worktree_mismatch"));
    }
    if job["branch"].is_string() && job["branch"] != scope.facts["branch"] {
        return Err(denied("branch_changed"));
    }
    if !job["started_at"].is_string() || job["status"] == "queued" {
        return Err(denied("execution_unknown"));
    }
    if let Some(next) = state["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["continued_from"] == job["id"] || j["restarted_from"] == job["id"])
    {
        let mut err = denied("successor_exists");
        if authorized(ctx, next) && valid(text(&next["id"])) {
            err.1["successor_job_id"] = next["id"].clone();
        }
        return Err(err);
    }
    if state["pending_followups"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|row| row["job_id"] == job["id"] && row["execution_id"] == q["executionId"])
    {
        return Err(denied("operation_busy"));
    }
    if !valid(text(&job["conversation_id"])) {
        return Err(denied("missing_session"));
    }
    if state["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .chain(scope.facts["familyJobs"].as_array().into_iter().flatten())
        .any(|j| {
            !std::ptr::eq(j, job)
                && j["target"] == job["target"]
                && j["conversation_id"] == job["conversation_id"]
                && j["status"] == "running"
        })
    {
        return Err(denied("session_busy"));
    }
    scope.facts["canSteer"] = true.into();
    scope.facts["requirePreview"] = true.into();
    scope.facts["maxPromptBytes"] = MAX_CONTROL_PROMPT_BYTES.into();
    Ok(scope)
}

pub(super) fn execute(ctx: &Control) -> Reply {
    let q = request(ctx)?;
    let (root, dir) = resolve(ctx, &q)?;
    let state = read_state(&dir).map_err(|_| denied("state_unavailable"))?;
    if let Some(recorded) = state["workspace_root"].as_str()
        && workspace::workspace_trajectory_dir(&home(), Path::new(recorded)).as_ref() != Ok(&dir)
    {
        return Err(denied("workspace_mismatch"));
    }
    let mut matches = state["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|j| j["id"] == q["jobId"]);
    let job = matches.next().ok_or_else(|| denied("not_found"))?;
    if matches.next().is_some() {
        return Err(denied("ambiguous_job"));
    }
    if !authorized(ctx, job) {
        return Err(denied("forbidden"));
    }
    let preview = ctx.action == "steer:preview";
    if let Some(row) = history(&state, job, &q, ctx.action == "steer:receipt")? {
        let receipt = receipt(row, &state, &dir);
        if preview {
            let mut err = denied("operation_exists");
            err.1["receipt"] = receipt;
            return Err(err);
        }
        return Ok(json!({"ok":true,"claimed":false,"receipt":receipt}));
    }
    let scope = preflight(ctx, &root, job, &state, &q)?;
    let plan = dispatch::preview_steer(&scope, &q).map_err(error)?;
    if preview {
        return Ok(plan);
    }
    if plan["interrupts"] == true && q["confirmedWorkerId"] != plan["worker_id"] {
        return Err(denied("interrupt_confirmation_required"));
    }
    if q["previewId"] != plan["preview_id"] {
        return Err(denied("stale_snapshot"));
    }
    let child = id(text(&job["target"]));
    // No driver currently verifies all four native injection guarantees. Core
    // requires an explicit cancellation confirmation before using resume.
    let row = dispatch::execute_steer(
        &scope,
        &q,
        &child,
        |_, _| Value::Null,
        |p, j| start(&scope, p, j),
    )
    .map_err(error)?;
    let claimed = row["continued_job_id"] == child
        || matches!(text(&row["progress"]), "stopped" | "unknown" | "injected");
    Ok(json!({"ok":true,"claimed":claimed,"receipt":receipt(&row,&state,&dir)}))
}
