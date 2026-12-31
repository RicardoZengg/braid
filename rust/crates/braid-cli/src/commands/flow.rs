//! Flow CLI admission and presentation. Checkpoint ownership lives in braid-core;
//! the same supervisor runs in the foreground and in `_flow_worker`.
pub(super) mod control;
mod repair;
mod spawn;
pub(super) mod verification;

use super::{flow_inspect, lifecycle::wait_single};
use crate::{Args, CliResult, new_id, paths, root, spawn_worker, timestamp, trajectory};
use braid_core::{
    flow::staged::Definition,
    lifecycle,
    reader::workspace::{Workspace, git_common_dir},
    store::{jobs, policy_store},
};
use serde_json::{Value, json};
use std::{env, fs, io::Write, path::Path, process};

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn env_value(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

/// Do not hash a serde_json::Value round trip: pool and schema order is part of the hash.
pub(super) fn frozen(job: &Value, dir: &Path) -> CliResult<Definition> {
    let id = text(&job["id"]);
    let file = dir.join("jobs").join(format!("{id}.spec.json"));
    if id.is_empty()
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || file != Path::new(text(&job["spec_file"]))
        || file.is_symlink()
        || dir.is_symlink()
        || dir.join("jobs").is_symlink()
    {
        return Err("invalid_spec_path".into());
    }
    let (spec, order) = crate::order::Order::parse(&fs::read(file)?)?;
    if spec["id"] != id || spec["target"] != "flow" {
        return Err("invalid_flow_spec".into());
    }
    if spec["workflow_definition"].is_null() {
        return Err(
            format!("Flow job \"{id}\" has no frozen workflow definition to rerun.").into(),
        );
    }
    let raw = serde_json::to_string(&crate::order::Wire(
        &spec["workflow_definition"],
        &order,
        "workflow_definition",
    ))?;
    Ok(Definition::parse(&raw)?)
}

fn attribution(id: &str) -> Value {
    let explicit = env_value("BRAID_CALLER_SESSION_ID");
    let session = explicit
        .clone()
        .or_else(|| env_value("ANTIGRAVITY_CONVERSATION_ID"));
    let host = env_value("BRAID_CALLER_HOST").or_else(|| {
        explicit
            .is_none()
            .then(|| if session.is_some() { "agy" } else { "cli" }.into())
    });
    let mut attr = json!({
        "caller_host":host,"caller_session_id":session,
        "root_caller":{"host":host,"session_id":session},
        "flow_id":id,"flow_stage":"flow"
    });
    if let Some(title) = env_value("BRAID_CALLER_SESSION_TITLE") {
        attr["caller_session_title"] = json!(title);
        attr["root_caller"]["title_snapshot"] = title.into();
    }
    if let Some(parent) = env_value("BRAID_PARENT_JOB_ID") {
        attr["parent_job_id"] = parent.into();
    }
    attr
}

fn launch(a: &Args, resolved: Value, root: &Path) -> CliResult {
    let file = Path::new(text(&resolved["filePath"]));
    if !file.extension().is_some_and(|ext| {
        ["mjs", "json", "yml", "yaml"]
            .iter()
            .any(|s| ext.eq_ignore_ascii_case(s))
    }) {
        return Err(format!("unsupported flow file: {}", file.display()).into());
    }
    let task = a.prompt()?;
    let raw = a.get("timeout").unwrap_or("120m");
    let timeout =
        lifecycle::parse_finite_timeout(&a.opts["timeout"], "120m", lifecycle::MAX_BACKGROUND_MS)
            .map_err(|why| match why {
            "finite_required" => {
                format!("--timeout \"{raw}\" is not allowed here (expected a finite duration)")
            }
            "timeout_ceiling" => format!("--timeout \"{raw}\" exceeds maximum 120m ceiling"),
            _ => format!("invalid --timeout \"{raw}\" (examples: 100s, 2m, 120m)"),
        })?;
    let permissions = ["restricted", "unrestricted"]
        .into_iter()
        .find(|flag| a.flag(flag));
    let name = text(&resolved["name"]);
    let specifier = if resolved["scope"] == "explicit" {
        &resolved["filePath"]
    } else {
        &resolved["name"]
    };
    let explicit = a
        .get("config")
        .filter(|p| !p.is_empty())
        .map(std::path::absolute)
        .transpose()?;
    let id = format!("flow-{}", new_id());
    let at = timestamp();
    let mut job = json!({
        "id":id,"target":"flow","flow_specifier":specifier,"readonly":false,
        "model":name,"effort":null,"timeout":timeout,"cwd":env::current_dir()?
    });
    job.as_object_mut()
        .unwrap()
        .extend(attribution(&id).as_object().unwrap().clone());
    let mut spec = job.clone();
    spec["root"] = json!(root);
    spec["flow_name"] = name.into();
    spec["flow_file"] = json!(file);
    spec["flow_scope"] = resolved["scope"].clone();
    spec["prompt"] = task.into();
    spec["permissions"] = json!(permissions);
    spec["explicit_config_path"] = json!(explicit);
    spec["created_at"] = json!(at);
    job["flow_name"] = name.into();

    let home = paths(a).home;
    let dir = trajectory(root)?;
    let files = dir.join("jobs");
    if dir.is_symlink() || files.is_symlink() || dir.join("state.json").is_symlink() {
        return Err("Invalid trajectory path".into());
    }
    Workspace::open(&home, root, None)?.load_state()?;
    fs::create_dir_all(&files)?;
    if let Some(common) = git_common_dir(root)? {
        policy_store::register_repo_trajectory(&home, &common, root, &dir, &at)?;
    }
    let spec_path = files.join(format!("{id}.spec.json"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    writeln!(options.open(spec_path)?, "{spec:#}")?;
    let foreground = a.flag("foreground");
    // On Unix the ESM host replaces its worker via exec; keep the CLI alive to print the result.
    let replaces_worker = cfg!(unix)
        && file
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("mjs"));
    let mut child = if foreground && !replaces_worker {
        None
    } else {
        Some(spawn_worker(
            "_flow_worker",
            &id,
            root,
            &files.join(format!("{id}.log")),
        )?)
    };
    job["pid"] = json!(child.as_ref().map_or_else(process::id, process::Child::id));
    job["started_at"] = json!(at);
    job["status"] = "running".into();
    job["permissions"] = permissions.unwrap_or("unrestricted").into();
    job["worker_identity"] = Value::Null;
    job["conversation_id"] = Value::Null;
    if let Err(err) = jobs::register_job(&dir, Some(root), job) {
        if let Some(process) = child.as_mut() {
            let _ = process.kill();
            let _ = process.wait();
        }
        return Err(err.into());
    }
    if foreground || a.flag("wait") {
        if child.is_none() {
            braid_runtime::worker::cmd_flow_worker(&id)?;
        } else if !foreground {
            eprintln!("[braid] flow {id} started (flow={name}, timeout={timeout})");
        }
        let budget = lifecycle::resolve_wait_budget_ms(&json!(timeout), lifecycle::WAIT_GRACE_MS)?;
        return wait_single(root, &id, budget, !foreground);
    }
    if a.flag("json") {
        println!(
            "{}",
            json!({"job_id":id,"flow_id":id,"flow":name,"flow_file":file,
            "target":"flow","status":"running","permissions":permissions.unwrap_or("unrestricted"),
            "timeout":timeout,"started_at":at})
        );
    } else {
        println!(
            "Flow {id} started (flow={name}, timeout={timeout}).\nCollect with: braid wait {id}"
        );
    }
    Ok(0)
}

pub fn run(a: &Args) -> CliResult {
    let first = a.pos.first().map(String::as_str).unwrap_or_default();
    match first {
        "init" | "list" | "validate" | "trace" | "status" => return flow_inspect::run(a),
        "approve" | "resume" | "rerun" | "cancel" => return control::run(a, first),
        "spawn" => return spawn::run(a),
        "repair" => return repair::run(a),
        _ => {}
    }
    if a.flag("readonly") {
        return Err(
            "`flow` access is configured per-agent via `agent(..., { readonly: true })`".into(),
        );
    }
    if a.flag("wait") && a.flag("json") {
        return Err("cannot combine `--wait` and `--json`".into());
    }
    if a.flag("wait") && a.flag("foreground") {
        return Err("cannot combine `--wait` and `--foreground`".into());
    }
    a.validate_permissions()?;
    let index = usize::from(matches!(first, "run" | "start"));
    let specifier = a.pos.get(index).filter(|s| !s.is_empty()).ok_or(concat!(
        "`flow` requires `<flow-name-or-path.mjs>`, or a subcommand ",
        "(`list`, `status`, `validate`, `trace`, `spawn`, `approve`, `resume`, `cancel`, ",
        "`rerun`, `repair`, `init`)"
    ))?;
    launch(a, flow_inspect::resolve(a, specifier)?, &root()?)
}
