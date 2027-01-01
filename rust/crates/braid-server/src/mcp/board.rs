//! Codex App requests are pinned to one trajectory, not a repo-family job lookup.
mod context;
mod projection;

use super::{control, core_error, jobs, paths, text, validate_cwd};
use braid_core::reader::{policy, workspace};
use braid_runtime::host_probes;
use context::Scope;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const UNAVAILABLE: &str = "Task unavailable in this view.";
const CHANGED: &str = "Workspace changed. Reopen the task.";
const CHOOSE: &str = "Choose a workspace in Braid.";

pub(super) fn trajectories() -> Result<Vec<Value>, String> {
    Ok(context::list(None)?.0)
}

// Keep the original order of opaque objects used by JS recovery revisions and flow hashes.
pub(super) fn fragments(raw: &str) -> impl Iterator<Item = (String, &str)> {
    let raw = raw.trim();
    let object = raw.starts_with('{');
    let mut rest = raw
        .strip_prefix(if object { '{' } else { '[' })
        .and_then(|s| s.strip_suffix(if object { '}' } else { ']' }))
        .unwrap_or_default()
        .trim();
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let key = if object {
            let mut key = serde_json::Deserializer::from_str(rest).into_iter::<String>();
            let name = key.next()?.ok()?;
            rest = rest[key.byte_offset()..]
                .trim_start()
                .strip_prefix(':')?
                .trim_start();
            name
        } else {
            String::new()
        };
        let mut iter =
            serde_json::Deserializer::from_str(rest).into_iter::<serde::de::IgnoredAny>();
        iter.next()?.ok()?;
        let (part, tail) = rest.split_at(iter.byte_offset());
        rest = tail.trim_start();
        if !rest.is_empty() {
            rest = rest.strip_prefix(',')?.trim_start();
        }
        Some((key, part))
    })
}

pub(super) fn call(args: &Value, session: Option<&str>) -> Value {
    match action(args, session) {
        Ok(data) => json!({"content":[],"structuredContent":data}),
        Err(message) => {
            let meta = if message == UNAVAILABLE {
                json!({"status":403,"code":"task_unavailable"})
            } else {
                json!({})
            };
            json!({"isError":true,"content":[{"type":"text","text":message}],"_meta":meta})
        }
    }
}

pub(super) fn visible(job: &Value, session: Option<&str>) -> bool {
    let Some(session) = session else {
        return host_probes::is_job_visible_to_host(job, Some("codex"));
    };
    let owner = |key: &str, fallback: &str| {
        job["root_caller"][key]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&job[fallback]))
    };
    job["archived_at"].is_null()
        && policy::normalize_host_id(owner("host", "caller_host")).as_deref() == Some("codex")
        && owner("session_id", "caller_session_id") == session
}

pub(super) fn check_paths(job: &Value, dir: &Path) -> Result<(), String> {
    let jobs = dir.join("jobs");
    let id = text(&job["id"]);
    if id.is_empty()
        || id.contains(['/', '\\', '\0', ':'])
        || id == "."
        || id == ".."
        || dir.is_symlink()
        || jobs.is_symlink()
    {
        return Err("Invalid trajectory path".into());
    }
    for field in [
        "spec_file",
        "log_file",
        "events_file",
        "progress_file",
        "result_file",
    ] {
        let value = text(&job[field]);
        if value.is_empty() {
            continue;
        }
        let path = Path::new(value);
        if path.parent() != Some(&jobs)
            || !path.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
                s.strip_prefix(id)
                    .is_some_and(|suffix| suffix.starts_with('.') && !suffix.contains(':'))
            })
            || path.is_symlink()
            || (field == "result_file" && Path::new(&format!("{value}.status.json")).is_symlink())
            || (field == "spec_file" && Path::new(&format!("{value}.cancel")).is_symlink())
        {
            return Err("Invalid trajectory artifact path".into());
        }
    }
    Ok(())
}

fn thread_scope(p: &Value, session: Option<&str>, action: &str) -> Result<Scope, String> {
    if session.is_none() || p["sessionId"].as_str() != session {
        return Err("Open Braid in the current Codex thread.".into());
    }
    let cwd = Path::new(text(&p["workspace"]));
    if !cwd.is_absolute() {
        return Err("Enter an absolute workspace path.".into());
    }
    if action != "steer:receipt" || cwd.exists() {
        validate_cwd(&p["workspace"])?;
    }
    let root = workspace::repo_root(cwd, None).map_err(core_error)?;
    let dir = workspace::workspace_trajectory_dir(&paths().home, &root).map_err(core_error)?;
    if !p["trajectoryId"].is_null()
        && p["trajectoryId"] != ""
        && p["trajectoryId"].as_str() != dir.file_name().and_then(|s| s.to_str())
    {
        return Err(CHANGED.into());
    }
    Scope::load(dir, Some(root))
}

fn dispatch_cwd(value: &Value) -> Result<PathBuf, String> {
    let s = value.as_str().ok_or("Invalid cwd")?.trim();
    if s.contains('\0') || !Path::new(s).is_absolute() {
        return Err("Enter an absolute working directory path.".into());
    }
    validate_cwd(value)
}

fn send(p: &Value, root: &Path, session: Option<&str>) -> Result<Value, String> {
    if !policy::agent_ids().iter().any(|id| p["to"] == *id) || text(&p["prompt"]).trim().is_empty()
    {
        return Err("Select an agent and enter a prompt.".into());
    }
    let cwd = if text(&p["cwd"]).trim().is_empty() {
        dispatch_cwd(&json!(root))?
    } else {
        dispatch_cwd(&p["cwd"])?
    };
    let mut input = json!({"cwd":cwd,"to":p["to"],"prompt":p["prompt"]});
    for key in ["readonly", "raw"] {
        if p[key].is_boolean() {
            input[key] = p[key].clone();
        }
    }
    for key in ["model", "effort", "timeout", "verifyCmd", "worktree"] {
        let Some(v) = p.get(key) else { continue };
        if (v.is_null() && !matches!(key, "model" | "effort")) || (key == "worktree" && v == false)
        {
            continue;
        }
        if key == "worktree" && v == true {
            input[key] = json!(true);
        } else if !text(v).trim().is_empty() {
            input[key] = json!(text(v).trim());
        } else if key != "verifyCmd" || !v.is_string() {
            return Err(format!("Invalid {key}"));
        }
    }
    control::call("send", &input, Some(root), session)
}

fn action(args: &Value, session: Option<&str>) -> Result<Value, String> {
    let thread = match text(&args["surface"]) {
        "thread" => true,
        "global" => false,
        _ => return Err("Unknown Braid surface.".into()),
    };
    let session = session.filter(|_| thread);
    let action = text(&args["action"]);
    let p = &args["payload"];
    let trajectory = text(&p["trajectoryId"]).trim();
    match action {
        "context" => return context::get(thread, session),
        "trajectories:list" => return Ok(json!({"ok":true,"trajectories":trajectories()?})),
        "list" if !thread && trajectory.is_empty() => {
            let mut data = projection::preferences(None)?;
            data["ok"] = json!(true);
            data["jobs"] = json!([]);
            return Ok(data);
        }
        _ => {}
    }
    let scope = if thread {
        Some(thread_scope(p, session, action)?)
    } else if !trajectory.is_empty() && matches!(action, "routing:status" | "routing:preview") {
        Some(Scope::global(trajectory)?)
    } else {
        None
    };
    match action {
        "models" | "settings:get" | "settings:patch" | "routing:status" | "routing:preview"
        | "routing:reset" | "config" | "doctor" | "update:check" | "update:apply" => {
            let root = scope.as_ref().and_then(|s| s.root.as_deref());
            return control::call(action, p, root, session);
        }
        "worktree:list" if !thread && p["allWorkspaces"] == true => {
            return control::call(action, p, None, None);
        }
        "send" if !thread && trajectory.is_empty() => {
            if text(&p["workspace"]).trim().is_empty() {
                return Err(CHOOSE.into());
            }
            let root =
                workspace::repo_root(&dispatch_cwd(&p["workspace"])?, None).map_err(core_error)?;
            return send(p, &root, None);
        }
        _ => {}
    }
    let scope = match scope {
        Some(scope) => scope,
        None => Scope::global(trajectory)?,
    };
    if matches!(action, "list" | "detail") {
        return projection::query(&scope, session, (action == "detail").then_some(p));
    }
    let root = scope.root.as_deref().ok_or(CHOOSE)?;
    // A CLI mutation resolves from cwd again. Do not let a legacy or moved trajectory
    // turn an authorized ID into a different job with the same name in another repo.
    let resolved = workspace::repo_root(root, None).map_err(core_error)?;
    if workspace::workspace_trajectory_dir(&paths().home, &resolved).map_err(core_error)?
        != scope.dir
    {
        return Err(CHANGED.into());
    }
    match action {
        "send" => return send(p, root, session),
        "worktree:list" | "worktree:cleanup" | "worktree:preflight" | "session:note" => {
            if thread && action == "worktree:list" && p["allWorkspaces"] == true {
                return Err(UNAVAILABLE.into());
            }
            return control::call(action, p, Some(root), session);
        }
        "archive" if !thread => {}
        "diff" | "export-markdown" | "handoff-summary" | "continue" | "restart" | "handoff"
        | "fork" | "cancel" | "delete" | "callback:retry" | "steer" | "steer:preview"
        | "steer:receipt" | "flow:approve" | "flow:cancel" | "flow:rerun" => {}
        _ => return Err("Unknown board action.".into()),
    }
    let id = control::job_id(action, p);
    let check = |id: &str, missing_ok: bool| {
        !id.is_empty()
            && id == id.trim()
            && scope
                .jobs
                .iter()
                .find(|j| j["id"] == id)
                .map_or(missing_ok, |job| visible(job, session))
    };
    if matches!(action, "delete" | "archive") {
        let allowed = if p["ids"].is_null() {
            check(id, true)
        } else {
            p["ids"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id| check(text(id), true)))
        };
        if !allowed {
            return Err(UNAVAILABLE.into());
        }
    } else if !check(id, false) {
        return Err(UNAVAILABLE.into());
    }
    if action == "export-markdown" {
        let jobs: Vec<_> = scope
            .jobs
            .into_iter()
            .filter(|j| visible(j, session))
            .collect();
        return jobs::export_markdown(&jobs, id);
    }
    if action.starts_with("steer") && trajectory != scope.id() {
        return Err(CHANGED.into());
    }
    if matches!(
        action,
        "continue"
            | "restart"
            | "cancel"
            | "callback:retry"
            | "handoff"
            | "fork"
            | "flow:approve"
            | "flow:cancel"
            | "flow:rerun"
    ) {
        let detail = json!({"id":id,"executionId":p["executionId"]});
        let live = projection::query(&scope, session, Some(&detail))?;
        if let Some(reason) = recovery_denial(&live, p, action) {
            return Ok(control::denied(reason));
        }
        if action == "flow:approve" && text(&p["stageKey"]).trim().is_empty() {
            let keys = live["workflow_approval_evidence"]["approvals"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|a| text(&a["waiting_stage"]["key"]))
                .collect::<Vec<_>>()
                .join(", ");
            return Ok(
                json!({"ok":false,"status":400,"error":format!("Specify stageKey: {keys}")}),
            );
        }
    }
    control::call(action, p, Some(root), session)
}

fn recovery_denial<'a>(live: &'a Value, p: &Value, action: &str) -> Option<&'a str> {
    let job = &live["job"];
    if live["ok"] != true
        || !live["recovery"].is_object()
        || ["trajectoryId", "executionId", "recoveryRevision"]
            .iter()
            .any(|&key| text(&p[key]).is_empty())
        || p["trajectoryId"] != job["trajectory_id"]
        || p["executionId"] != job["execution_id"]
        || p["recoveryRevision"] != job["recovery"]["revision"]
    {
        return Some("stale_snapshot");
    }
    if matches!(action, "continue" | "restart" | "handoff" | "fork")
        && ((job["readonly"] == true && p.get("readonly").is_some_and(|v| v != true))
            || (!p["permissions"].is_null() && p["permissions"] != job["permissions"])
            || !p["config"].is_null()
            || !p["explicitConfigPath"].is_null())
    {
        return Some("permission_denied");
    }
    let evidence = &live["recovery"];
    if let Some(reason) = evidence["blocked"]
        .as_str()
        .or_else(|| evidence["actions"][action].as_str())
    {
        return Some(reason);
    }
    if action == "callback:retry" {
        let kind = text(&p["kind"]).trim();
        let receipt = live["callback_receipts"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|r| r["kind"] == kind);
        if !p["attemptId"].is_null() && receipt.is_none_or(|r| r["attempt_id"] != p["attemptId"]) {
            return Some("stale_snapshot");
        }
        if matches!(kind, "webhook" | "command")
            && !evidence["retryable_channels"]
                .as_array()
                .is_some_and(|items| items.iter().any(|v| v == kind))
        {
            return Some("channel_unavailable");
        }
    }
    if action == "flow:approve"
        && !text(&p["stageKey"]).trim().is_empty()
        && (text(&p["approvalRevision"]).is_empty()
            || p["approvalRevision"] != evidence["approval_revision"]
            || evidence["blocked_stages"]
                .as_array()
                .is_none_or(|keys| keys.contains(&p["stageKey"]))
            || !live["workflow_approval_evidence"]["approvals"]
                .as_array()
                .is_some_and(|items| {
                    items
                        .iter()
                        .any(|a| a["waiting_stage"]["key"] == p["stageKey"])
                }))
    {
        return Some("approval_changed");
    }
    if matches!(action, "continue" | "restart" | "handoff" | "fork")
        && matches!(text(&job["status"]), "running" | "queued")
    {
        return Some("still_running");
    }
    None
}
