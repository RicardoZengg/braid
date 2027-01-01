//! Codex board controls. The caller and workspace come from board authorization, never JSON.
mod diff;
mod launch;

use super::{
    actions, board, core_error, exec, iso_time, now_ms, paths, redact, settings, text,
    tools::Caller, worktree,
};
use braid_core::{
    dispatch, lifecycle,
    reader::{policy, state, workspace},
};
use serde_json::{Value, json};
use std::{env, path::Path, time::Duration};

fn invalid(message: &str) -> Value {
    json!({"ok":false,"status":400,"error":message})
}

pub(super) fn denied(reason: &str) -> Value {
    json!({"ok":false,"status":409,"code":reason,"reason":reason,
        "error":format!("Recovery unavailable: {reason}. Refresh the evidence.")})
}

fn failure(e: braid_core::CoreError) -> Value {
    let reason = core_error(e);
    let status = match reason.as_str() {
        "unauthorized" => 403,
        "invalid_input" => 400,
        _ => 409,
    };
    json!({"ok":false,"status":status,"reason":reason,"code":reason,
        "error":format!("Control action rejected: {reason}.")})
}

pub(super) fn job_id<'a>(action: &str, p: &'a Value) -> &'a str {
    if action.starts_with("flow:") {
        ["flowId", "flow_id", "id"]
            .iter()
            .map(|&k| text(&p[k]).trim())
            .find(|s| !s.is_empty())
            .unwrap_or_default()
    } else {
        text(&p["id"])
    }
}

// These CLI operations own the staged supervisor, callback transport and update cache.
// Always use the native executable, a fixed command and a fresh allowlisted argument object.
fn cli(name: &str, args: &Value, root: &Path, session: Option<&str>) -> Result<Value, String> {
    let caller = Caller {
        host: Some("codex".into()),
        session: session.map(str::to_owned),
        apps: true,
    };
    let output = exec::run(name, args, root, &caller)?;
    if let Ok(body @ Value::Object(_)) = serde_json::from_slice(&output.stdout)
        && (output.status.success()
            || body["ok"] == false
            || (name == "braid_callback" && body["kind"] == args["kind"]))
    {
        return Ok(body);
    }
    let error = redact(String::from_utf8_lossy(&output.stderr).trim());
    Ok(invalid(if error.is_empty() {
        "No control response from Braid."
    } else {
        &error
    }))
}

fn update(action: &str, root: Option<&Path>) -> Result<Value, String> {
    let config = policy::load_effective_config(&paths(), root, false).map_err(core_error)?;
    let mut info = settings::cached_update(&config.config);
    if action == "update:apply" {
        // Codex plugin installations require the host's manual upgrade path.
        return Ok(
            json!({"ok":false,"status":409,"downgraded":true,"applied":false,
            "reason":info["downgrade_reason"],"code":info["downgrade_reason"],
            "upgrade_command":info["upgrade_command"],"install_mode":info["install_mode"]}),
        );
    }
    if info["disabled_by_env"] != true {
        let result = cli(
            "braid_update",
            &json!({"check":true}),
            root.unwrap_or(&env::temp_dir()),
            None,
        )?;
        info = settings::cached_update(&config.config);
        for key in ["ok", "latest_version", "update_available", "error"] {
            if let Some(v) = result.get(key) {
                info[key] = v.clone();
            }
        }
    }
    Ok(json!({"ok":true,"update":info}))
}

fn family_error(root: &Path, p: &Value) -> Option<Value> {
    for key in ["workspace", "repoRoot", "repo_root"] {
        let raw = text(&p[key]).trim();
        if raw.is_empty() {
            continue;
        }
        let Ok(candidate) = workspace::repo_root(Path::new(raw), None) else {
            return Some(invalid(&format!("Invalid payload.{key}.")));
        };
        if candidate != root
            && !candidate
                .canonicalize()
                .is_ok_and(|c| root.canonicalize().is_ok_and(|r| r == c))
            && !workspace::git_common_dir(root)
                .ok()
                .flatten()
                .is_some_and(|dir| {
                    workspace::git_common_dir(&candidate).ok().flatten() == Some(dir)
                })
        {
            return Some(invalid(&format!(
                "payload.{key} does not belong to the bound workspace repo family."
            )));
        }
    }
    None
}

fn flow(
    action: &str,
    p: &Value,
    job: &Value,
    root: &Path,
    session: Option<&str>,
) -> Result<Value, String> {
    if job["target"] != "flow" || !job["workflow"].is_object() {
        return Ok(invalid("Job is not a staged checkpointed workflow."));
    }
    let stage = if action == "rerun" {
        let stage = ["fromStage", "from_stage", "stage"]
            .into_iter()
            .find_map(|k| p[k].as_str())
            .unwrap_or_default()
            .trim();
        if stage.is_empty() {
            return Ok(invalid("Missing fromStage."));
        }
        if job["status"] == "running" {
            return Ok(denied("still_running"));
        }
        stage
    } else {
        text(&p["stageKey"])
    };
    let args = json!({"action":action,"id":job["id"],"stage":stage});
    let mut result = cli("braid_flow", &args, root, session)?;
    if action == "approve" && result["ok"] == true {
        result["approved"] = true.into();
        result["stage_key"] = stage.into();
        result["already_approved"] = (result["already_approved"] == true).into();
    }
    Ok(result)
}

fn callback(p: &Value, job: &Value, root: &Path, session: Option<&str>) -> Result<Value, String> {
    let kind = text(&p["kind"]).trim();
    if !matches!(kind, "webhook" | "command") {
        return Ok(invalid("kind must be \"webhook\" or \"command\"."));
    }
    let receipt = cli(
        "braid_callback",
        &json!({"id":job["id"],"kind":kind}),
        root,
        session,
    )?;
    if receipt["kind"] != kind {
        return Ok(receipt);
    }
    let state = workspace::Workspace::open(&paths().home, root, None)
        .and_then(|ws| ws.load_state())
        .map_err(core_error)?;
    let latest = state["jobs"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| board::visible(row, session) && state::same_worker(row, job));
    Ok(json!({"ok":true,"receipt":receipt,"job":latest}))
}

pub(super) fn call(
    action: &str,
    p: &Value,
    root: Option<&Path>,
    session: Option<&str>,
) -> Result<Value, String> {
    match action {
        "models" | "settings:get" | "settings:patch" | "config" | "doctor" | "routing:status"
        | "routing:preview" | "routing:reset" => return settings::call(action, p, root, session),
        "update:check" | "update:apply" => return update(action, root),
        "worktree:list" => return worktree::inventory(root),
        _ => {}
    }
    let root = root.ok_or("Choose a workspace in Braid.")?;
    if let Some(error) = family_error(root, p) {
        return Ok(error);
    }
    match action {
        "archive" | "delete" | "session:note" | "handoff-summary" => {
            return actions::call(action, p, root, session);
        }
        "worktree:preflight" | "worktree:cleanup" => return worktree::control(action, p, root),
        _ => {}
    }
    let home = paths().home;
    let dir = workspace::workspace_trajectory_dir(&home, root).map_err(core_error)?;
    if home.join("trajectories").is_symlink()
        || dir.is_symlink()
        || dir.join("state.json").is_symlink()
        || dir.join("jobs").is_symlink()
    {
        return Err("Invalid trajectory path".into());
    }
    if action == "send" {
        return launch::run(action, p, root, session, &Value::Null);
    }
    let state = state::load_state(&dir).map_err(core_error)?;
    let id = job_id(action, p);
    let mut matches = state["jobs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|j| j["id"] == id);
    let job = matches
        .next()
        .filter(|j| matches.next().is_none() && board::visible(j, session))
        .ok_or("Task unavailable in this view.")?;
    board::check_paths(job, &dir)?;
    match action {
        "diff" => return Ok(diff::read(root, job, p)),
        "steer:receipt" => return Ok(launch::receipt(&state, job, p)),
        "steer:preview" | "steer" | "continue" | "restart" | "handoff" | "fork" => {
            return launch::run(action, p, root, session, job);
        }
        _ => {}
    }

    // Re-read the original wire order just before handing a mutation to its owner.
    let facts = json!({"host":"codex","sessionId":session,"global":session.is_none()});
    let mut scope =
        dispatch::Scope::new(&home, root, &iso_time(now_ms() as i64), facts).map_err(core_error)?;
    scope.entry = dispatch::Entry::Control;
    if !dispatch::recovery_selection(&scope, id).is_ok_and(|actual| {
        ["executionId", "trajectoryId", "recoveryRevision"]
            .iter()
            .all(|&k| actual[k] == p[k])
    }) {
        return Ok(denied("stale_snapshot"));
    }
    match action {
        "cancel" => {
            let budget = Duration::from_millis(lifecycle::CANCEL_WAIT_MS);
            Ok(match lifecycle::cancel_job_tree(&[&dir], job, budget) {
                Ok(r) => {
                    json!({"ok":r.ok,"job_id":id,"status":r.job["status"],"requested":r.requested,"remaining":r.remaining})
                }
                Err(e) => failure(e),
            })
        }
        "callback:retry" => callback(p, job, root, session),
        "flow:approve" | "flow:cancel" | "flow:rerun" => flow(&action[5..], p, job, root, session),
        _ => Err("Unknown board action.".into()),
    }
}
