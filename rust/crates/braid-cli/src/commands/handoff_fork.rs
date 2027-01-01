//! A handoff preserves attribution and the thread; a fork starts a new one.
use super::{dispatch, lifecycle, worktree};
use crate::{Args, CliResult, locate, new_id};
use braid_core::{
    dispatch::{dispatch_fork, dispatch_handoff},
    lifecycle::{WAIT_GRACE_MS, parse_valid_send_timeout, resolve_composite_wait_budget_ms},
};
use braid_runtime::drivers;
use serde_json::{Value, json};
use std::path::Path;

fn fork_base(a: &Args, prior: &Value, root: &Path) -> CliResult<String> {
    if let Some(base) = a.get("baseCommit").map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(base.to_owned());
    }
    let id = &prior["id"];
    let hint = "pass --base-commit <sha|ref> to fork with --worktree.";
    let anchor = ["end_head", "base_head"]
        .into_iter()
        .find_map(|k| prior[k].as_str().filter(|v| !v.is_empty()))
        .ok_or_else(|| format!("Job {id} has no end_head/base_head git anchor; {hint}"))?;
    worktree::commit(root, anchor).ok_or_else(|| {
        format!(
            "Git anchor \"{anchor}\" from job {id} is not resolvable in this repository; {hint}"
        )
        .into()
    })
}

fn emit(a: &Args, id: &str, prior: &Value, record: &Value) {
    let fork = a.cmd == "fork";
    let tree = fork && record["worktree_path"].is_string();
    if a.flag("json") {
        let mut payload = json!({
            "ok":true, "job_id":record["id"], "from_target":prior["target"],
            "target":record["target"], "thread_id":record["thread_id"],
            "status":record["status"], "model":record["model"], "effort":record["effort"]
        });
        payload[if fork {
            "forked_from"
        } else {
            "handed_off_from"
        }] = prior["id"].clone();
        if tree {
            for key in ["worktree_path", "worktree_branch", "worktree_base_commit"] {
                payload[key] = record[key].clone();
            }
        }
        println!("{payload}");
        return;
    }
    let action = if fork { "Forked" } else { "Handed off" };
    let detail = if fork {
        " as an independent new thread"
    } else {
        ""
    };
    let from = prior["target"].as_str().unwrap_or_default();
    let to = record["target"].as_str().unwrap_or_default();
    let child = record["id"].as_str().unwrap_or_default();
    println!("{action} {id} ({from}) -> {child} ({to}){detail}.");
    if tree {
        let path = record["worktree_path"].as_str().unwrap_or_default();
        let branch = record["worktree_branch"]
            .as_str()
            .unwrap_or("braid/worktree");
        let suffix = record["worktree_base_commit"]
            .as_str()
            .map(|s| format!(" @ {s:.10}"))
            .unwrap_or_default();
        println!("Worktree: {path} ({branch}{suffix})");
    }
    println!("Collect with: braid wait {child}");
}

pub fn run(a: &Args) -> CliResult {
    a.validate_permissions()?;
    let wait_override = dispatch::wait_override(a)?;
    let fork = a.cmd == "fork";
    let id = a
        .pos
        .first()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| a.get("id"))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("`{}` requires `<job-id>`", a.cmd))?;
    let to = a.get("to").filter(|v| !v.is_empty());
    if !fork && to.is_none() {
        return Err("`handoff` requires `--to <agy|codex|claude|dsh|grok>`".into());
    }
    let note = if a.flag("stdin")
        || ["prompt", "promptFile"]
            .iter()
            .any(|k| a.get(k).is_some_and(|s| !s.is_empty()))
    {
        a.prompt()?
    } else {
        String::new()
    };
    let key = id.trim();
    if key.is_empty() {
        return Err("Missing source job id.".into());
    }
    if !fork && let Some(target) = to.map(|s| s.trim().to_lowercase()) {
        if target.is_empty() {
            return Err("Handoff requires --to <target>.".into());
        }
        if !drivers::is_valid_target(&target) {
            return Err(format!(
                "unknown target \"{target}\" (active targets: {})",
                drivers::TARGET_IDS.join(", ")
            )
            .into());
        }
    }
    let found = locate(a, Some(key)).map_err(|_| format!("Job \"{key}\" not found."))?;
    let prior = &found.job;
    if prior["target"] == "flow" {
        let verb = if fork { "fork" } else { "hand off" };
        return Err(format!("Cannot {verb} flow job \"{key}\".").into());
    }
    if lifecycle::inspect(prior)?["status"] == "running" {
        return Err(format!("Job \"{key}\" is still running.").into());
    }
    let target = to
        .or_else(|| prior["target"].as_str())
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if target.is_empty() {
        return Err("Missing target harness.".into());
    }
    let cwd = prior["cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(Path::new)
        .unwrap_or(&found.root);
    if !cwd.exists() {
        return Err(format!("Working directory \"{}\" no longer exists.", cwd.display()).into());
    }
    let mut scope = dispatch::scope(a, &found.root)?;
    scope.facts["prior"] = prior.clone();
    dispatch::validate_target(&scope, &target)?;
    let timeout = a
        .get("timeout")
        .filter(|s| !s.is_empty())
        .or_else(|| prior["timeout"].as_str())
        .or_else(|| scope.config.config["timeouts"]["send"].as_str())
        .unwrap_or("none");
    let timeout = parse_valid_send_timeout(&json!(timeout), "none").map_err(|e| match e {
        "timeout_ceiling" => format!("timeout \"{timeout}\" exceeds maximum 120m ceiling"),
        _ => format!("invalid timeout \"{timeout}\" (examples: none, 10m, 60m, 300s)"),
    })?;
    let mut request = json!({"id":key,"to":target,"prompt":note,"timeout":timeout});
    for k in ["model", "effort", "readonly", "restricted", "unrestricted"] {
        if let Some(value) = a.opts.get(k) {
            request[k] = value.clone();
        }
    }
    if a.flag("writable") && prior["readonly"] == true {
        // Check the old execution as-is. Only the new session can change access mode.
        request["readonly"] = true.into();
        scope.facts["explicitWritable"] = true.into();
    }
    let child = format!("{target}-{}", new_id());
    let name = a.get("worktree").map(str::trim).filter(|s| !s.is_empty());
    let mut tree = None;
    let plan = if fork {
        if a.flag("worktree") || name.is_some() {
            // Check the source, cwd and permissions before adding any new branch.
            dispatch_fork(&scope, &request, &child)?;
            let base = fork_base(a, prior, &found.root)?;
            let name = name.filter(|s| !s.eq_ignore_ascii_case("auto"));
            let wt = worktree::create(&found.root, cwd, name, Some(&base), a.flag("mirrorEnv"))?;
            request["baseCommit"] = wt.facts["base_commit"].clone();
            request["worktree"] = wt.facts["name"].clone();
            scope.facts["worktree"] = wt.facts.clone();
            tree = Some(wt);
        }
        dispatch_fork(&scope, &request, &child)
    } else {
        let base = prior["base_head"].as_str().unwrap_or("HEAD");
        if !base.starts_with('-') && cwd.canonicalize()?.starts_with(found.root.canonicalize()?) {
            scope.facts["diffStat"] = json!(worktree::read_git(
                cwd,
                &["diff", "--no-ext-diff", "--stat", base, "--"]
            ));
        }
        dispatch_handoff(&scope, &request, &child)
    };
    let plan = match plan {
        Ok(plan) => plan,
        Err(error) => {
            if let Some(wt) = tree {
                wt.rollback()?;
            }
            return Err(error.into());
        }
    };
    let root = Path::new(plan.spec()["root"].as_str().ok_or("Invalid job root")?).to_owned();
    let record = match dispatch::launch(&scope, plan) {
        Ok(record) => record,
        Err(error) => {
            if let Some(wt) = tree {
                wt.rollback()?;
            }
            return Err(error);
        }
    };
    if a.flag("wait") {
        let budget =
            resolve_composite_wait_budget_ms(&record["timeout"], wait_override, WAIT_GRACE_MS)?;
        return lifecycle::wait_single(&root, &child, budget, true);
    }
    emit(a, id, prior, &record);
    Ok(0)
}
