use super::{env_value, text};
use crate::{
    Args, CliResult,
    commands::{
        dispatch,
        lifecycle::{inspect, worker_check},
    },
    new_id, paths, root, trajectory,
};
use braid_core::{
    flow::{functional, plan_turn},
    lifecycle,
    reader::workspace::{Workspace, git_common_dir},
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn active(workspace: &Workspace, id: &str, owner: &str) -> CliResult<Value> {
    let gone = || format!("cannot spawn worker: {owner} \"{id}\" is no longer running");
    let job = workspace.lookup_job(Some(id)).map_err(|_| gone())?.job;
    if inspect(&job)?["status"] != "running" {
        return Err(gone().into());
    }
    if !job["cancel_requested_at"].is_null()
        || job["spec_file"]
            .as_str()
            .is_some_and(|s| Path::new(s).with_added_extension("cancel").exists())
    {
        return Err(
            format!("cannot spawn worker: {owner} \"{id}\" cancellation is in progress").into(),
        );
    }
    Ok(job)
}

fn prepare(a: &Args, path: &Path, name: &str, task: &str, current: &Path) -> CliResult<Value> {
    let roster: Value = serde_json::from_slice(&fs::read(path)?)?;
    let root = roster["repo_root"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map_or(current, Path::new);
    // A stale repo index is not authority to launch a worker in another repository.
    let same = match (git_common_dir(current)?, git_common_dir(root)?) {
        (Some(here), Some(there)) => here == there,
        (None, None) => current.canonicalize()? == root.canonicalize()?,
        _ => false,
    };
    if !same {
        return Err(format!(
            "cannot spawn worker from \"{}\": outside repository family of \"{}\"",
            current.display(),
            root.display()
        )
        .into());
    }
    let worker = roster["workers"]
        .get(name)
        .filter(|w| w.is_object())
        .ok_or_else(|| {
            let names = roster["workers"]
                .as_object()
                .map(|w| w.keys().cloned().collect::<Vec<_>>().join(", "))
                .unwrap_or_default();
            format!(
                "unknown worker \"{name}\" (available in roster: {})",
                if names.is_empty() { "none" } else { &names }
            )
        })?;
    let workspace = Workspace::open(&paths(a).home, root, None)?;
    let mut flow = Value::Null;
    let mut lead = Value::Null;
    if let Some(id) = roster["flow_id"].as_str().filter(|s| !s.is_empty()) {
        flow = active(&workspace, id, "owning flow")?;
        if flow["permissions"] == "unrestricted" && roster["permissions"].is_null() {
            flow["permissions"] = Value::Null;
        }
    }
    let lead_id = env_value("BRAID_PARENT_JOB_ID");
    if let Some(id) = lead_id.as_deref().filter(|id| roster["flow_id"] != *id) {
        lead = active(&workspace, id, "owning lead job")?;
    }
    let owner = json!({"pid":roster["owner_pid"],"worker_identity":roster["owner_identity"]});
    if let Some(pid) = owner["pid"].as_u64().filter(|p| *p > 1)
        && matches!(
            worker_check(&owner)["state"].as_str(),
            Some("exited" | "reused")
        )
    {
        return Err(format!(
            "cannot spawn worker: owning flow process (pid {pid}) is no longer active"
        )
        .into());
    }
    let raw = a.opts.get("timeout").unwrap_or(&worker["timeout"]);
    let timeout = lifecycle::parse_valid_send_timeout(raw, "none").map_err(|why| {
        let raw = text(raw);
        if why == "timeout_ceiling" {
            format!("--timeout \"{raw}\" exceeds maximum 120m ceiling")
        } else {
            format!("invalid --timeout \"{raw}\" (examples: none, 10m, 60m, 300s)")
        }
    })?;
    let cwd = std::env::current_dir()?;
    let flow_id = env_value("BRAID_FLOW_ID");
    let mut action = if flow.is_object()
        && roster["owner_identity"].is_object()
        && roster["repo_root"].is_string()
    {
        let host = json!({"root":root,"currentRoot":current,"cwd":cwd,"familyRoots":[current],
            "jobsDir":trajectory(root)?.join("jobs"),"flowId":flow_id.as_deref().unwrap_or(text(&flow["id"])),
            "ownerPid":flow["pid"],"ownerIdentity":roster["owner_identity"],"flow":flow,"lead":lead});
        functional::spawn(path, &host, name, task)?
    } else {
        // Ad-hoc rosters predate owner_identity. Never retry a denied managed spawn here.
        json!({"target":worker["target"],"model":worker["model"],"effort":worker["effort"],
            "readonly":worker["readonly"] == true || flow["readonly"] == true || lead["readonly"] == true,
            "permissions":roster["permissions"],"explicitConfigPath":roster["explicit_config_path"],
            "flowMeta":{"flowId":roster["flow_id"].as_str().or(flow_id.as_deref()),"parentJobId":lead_id,
                "flowStage":roster["stage"].as_str().unwrap_or("orchestrate"),"flowRole":name,
                "ownerPid":roster["owner_pid"],"ownerIdentity":roster["owner_identity"]}})
    };
    if lead["permissions"] == "restricted" || flow["permissions"] == "restricted" {
        action["permissions"] = "restricted".into();
    }
    let assigned = worker["name"].as_str().unwrap_or(name);
    let desc = worker["description"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| format!(" — {s}"))
        .unwrap_or_default();
    let mut prompt = String::new();
    let instructions = text(&worker["instructions"]).trim();
    if !instructions.is_empty() {
        prompt += &format!("[Standing Instructions]\n{instructions}\n\n");
    }
    action["prompt"] = format!("{prompt}[Assigned Worker: {assigned}{desc}]\n\n{task}").into();
    action["cwd"] = json!(cwd);
    action["timeout"] = timeout.into();
    Ok(action)
}

pub(super) fn run(a: &Args) -> CliResult {
    let name = a
        .pos
        .get(1)
        .filter(|s| !s.is_empty())
        .ok_or("`braid flow spawn` requires `<worker-name>`")?;
    let task = a.prompt()?;
    let path = env_value("BRAID_FLOW_ROSTER")
        .map(PathBuf::from)
        .filter(|p| p.is_file() && !p.is_symlink())
        .ok_or("`braid flow spawn` must be called inside a running `orchestrate()` lead session")?;
    let current = root()?;
    let action = prepare(a, &path, name, &task, &current)?;
    let mut args = a.clone();
    if action["explicitConfigPath"].is_string() {
        args.opts["config"] = action["explicitConfigPath"].clone();
    }
    let mut scope = dispatch::scope(&args, &current)?;
    let id = format!("{}-{}", text(&action["target"]), new_id());
    let plan = plan_turn(&mut scope, &action, &id)?;
    let job = dispatch::launch(&scope, plan)?;
    if a.flag("json") {
        println!(
            "{}",
            json!({"job_id":job["id"],"worker":name,"target":job["target"],
            "status":job["status"],"readonly":job["readonly"],"permissions":job["permissions"],
            "model":job["model"],"effort":job["effort"]})
        );
    } else {
        let target = text(&job["target"]);
        let model = job["model"].as_str().unwrap_or("default");
        println!(
            "Job {id} started (worker={name}, target={target}, model={model}).\nCollect with: braid wait {id}"
        );
    }
    Ok(0)
}
