//! Checkpoint control. Only the holder of a live resume claim may attach a supervisor.
use super::{flow_inspect, frozen, text, verification, wait_single};
use crate::{
    Args, CliResult,
    commands::lifecycle::{inspect, worker_check},
    paths, root, spawn_worker, trajectory,
};
use braid_core::{
    ErrorCategory,
    flow::checkpoint::{Control, Store},
    lifecycle,
    process::ProcessIdentity,
    reader::{state, workspace::Workspace},
    store::jobs,
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

fn cancel(a: &Args, job: &Value, dirs: &[PathBuf]) -> CliResult {
    let id = text(&job["id"]);
    let dir = &dirs[0];
    let all: Vec<_> = dirs.iter().map(PathBuf::as_path).collect();
    let view = inspect(job)?;
    let running = view["status"] == "running";
    let paused = view["status"] == "attention" && job["workflow"]["phase"] == "waiting_approval";
    let terminal = !running && !paused;
    let mut expected = job.clone();
    // Paused approvals are canceled atomically by cancel_job_tree itself. For a live
    // supervisor revoke the checkpoint first; a late tick cannot publish a new child.
    if running
        && job["workflow"].is_object()
        && !job["pid"].is_null()
        && job["workflow"]["phase"] != "canceled"
        && view["worker_check"]["state"] != "unknown"
    {
        let def = frozen(job, dir)?;
        let store = Store::new(dir, id, &def)?;
        let snapshot = store.view()?;
        if !jobs::same_worker(job, &snapshot["job"]) || snapshot["job"]["status"] != "running" {
            return Err("Flow execution changed; recheck before canceling.".into());
        }
        let canceled = store.control(&snapshot, Control::Cancel)?;
        let revoked = &canceled["job"];
        // Dispatch cooperative markers before publishing the new generation's report.
        lifecycle::cancel_job_tree(&all, revoked, Duration::ZERO)?;
        expected = jobs::publish_result(
            dir,
            revoked,
            &jobs::Report {
                status: "canceled",
                reason: Some("canceled"),
                body: &format!("Workflow {id} canceled by user.\n"),
                finished_at: text(&revoked["cancel_requested_at"]),
                ..Default::default()
            },
        )?;
    }
    let deadline = Instant::now() + Duration::from_millis(lifecycle::CANCEL_GRACE_MS);
    let final_job = loop {
        let receipt = lifecycle::cancel_job_tree(
            &all,
            &expected,
            deadline.saturating_duration_since(Instant::now()),
        )?;
        if receipt.ok {
            break receipt.job;
        }
        if Instant::now() >= deadline
            || receipt
                .remaining
                .iter()
                .any(|r| !matches!(r.reason.as_str(), "identity_unknown" | "worker_running"))
        {
            let detail = receipt
                .remaining
                .iter()
                .map(|r| format!("{}: {}", r.id, r.reason))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(format!("Workflow {id} cancellation unconfirmed ({detail}).").into());
        }
        expected = receipt.job;
        thread::sleep(Duration::from_millis(40));
    };
    let status = if terminal {
        text(&view["status"])
    } else {
        "canceled"
    };
    if a.flag("json") {
        let mut out = json!({"ok":true,"flow_id":id,"status":status,"was_running":running});
        if terminal {
            out["already_terminal"] = true.into();
        }
        if let Some(seq) = final_job["workflow"].get("execution_seq") {
            out["execution_seq"] = seq.clone();
        }
        println!("{out}");
    } else if terminal {
        println!("Workflow {id} is already {status}.");
    } else {
        println!("Workflow {id} canceled.");
    }
    Ok(0)
}

fn approval<'a>(a: &'a Args, action: &str, wf: &'a Value) -> CliResult<(Option<&'a str>, bool)> {
    let phase = text(&wf["phase"]);
    if action == "rerun" || (action != "approve" && phase != "waiting_approval") {
        return Ok((None, false));
    }
    if matches!(phase, "canceled" | "failed" | "done") {
        return Err(format!("Workflow is {phase} and cannot be approved.").into());
    }
    let waiting: Vec<_> = wf["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["phase"] == "waiting_approval" && s["approved_at"].is_null())
        .map(|s| text(&s["key"]))
        .collect();
    let key = if action == "approve" {
        a.pos.get(2).map(|s| s.trim()).unwrap_or_default()
    } else {
        ""
    };
    let key = if !key.is_empty() {
        key
    } else {
        match waiting.as_slice() {
            [] => {
                return Err(
                    format!("No stage is waiting for approval (workflow phase: {phase}).").into(),
                );
            }
            [one] => *one,
            _ => return Err(format!(
                "Multiple stages are waiting for approval ({}); specify the stageKey to approve.",
                waiting.join(", ")
            )
            .into()),
        }
    };
    let stage = wf["stages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["key"] == key)
        .ok_or_else(|| format!("Stage \"{key}\" not found in workflow."))?;
    let done = !stage["approved_at"].is_null();
    if !done && !waiting.contains(&key) {
        return Err(format!(
            "Stage \"{key}\" is not waiting for approval (workflow phase: {phase})."
        )
        .into());
    }
    Ok((Some(key), done))
}

pub(in crate::commands) fn attach(
    store: &Store<'_>,
    root: &Path,
    dir: &Path,
    claim: &Value,
) -> CliResult<u32> {
    let id = text(&claim["job"]["id"]);
    let log = dir.join("jobs").join(format!("{id}.log"));
    if log.is_symlink() || Path::new(text(&claim["job"]["log_file"])) != log {
        store.release(claim)?;
        return Err("invalid_log_path".into());
    }
    let mut child = match spawn_worker("_flow_worker", id, root, &log) {
        Ok(child) => child,
        Err(error) => {
            store.release(claim)?;
            return Err(error);
        }
    };
    let pid = child.id();
    let attached = (|| -> CliResult<()> {
        let identity = ProcessIdentity::probe(pid)?.ok_or("worker identity unavailable")?;
        store.attach(claim, pid, &json!(identity))?;
        Ok(())
    })();
    if let Err(err) = attached {
        let _ = child.kill();
        let _ = child.wait();
        let _ = store.release(claim);
        return Err(err);
    }
    Ok(pid)
}

fn resume(a: &Args, action: &str, job: &Value, root: &Path, dirs: &[PathBuf]) -> CliResult {
    let id = text(&job["id"]);
    let dir = &dirs[0];
    let rerun = action == "rerun";
    let from = a.get("from").unwrap_or_default();
    if !job["workflow"].is_object() {
        return Err(format!("Job \"{id}\" is not a resumable staged workflow.").into());
    }
    if !rerun && job["workflow"]["phase"] == "done" {
        return Err(format!("Flow job \"{id}\" already finished.").into());
    }
    let def = frozen(job, dir)?;
    let mut store = Store::new(dir, id, &def)?;
    for family in &dirs[1..] {
        store.add_worktree(family.clone())?;
    }
    if !rerun && (action == "approve" || job["workflow"]["phase"] == "waiting_approval") {
        let mut family = Vec::new();
        for member in dirs {
            if let Some(rows) = state::load_state(member)?["jobs"].as_array_mut() {
                family.append(rows);
            }
        }
        store.live = verification::live(&family, id);
    }
    let snapshot = store.view()?;
    let current = &snapshot["job"];
    if !jobs::same_worker(job, current) {
        return Err("Flow execution changed. Refresh the flow.".into());
    }
    if current["status"] == "running"
        && matches!(
            worker_check(current)["state"].as_str(),
            Some("exited" | "reused")
        )
    {
        store.exited = Some(current.clone());
    }
    let (stage, already_approved) = approval(a, action, &current["workflow"])?;
    let mut out = json!({"ok":true,"flow_id":id,"status":"running"});
    if !rerun {
        out["approved_stage"] = json!(stage);
    }
    let action = if rerun {
        Control::Rerun(from)
    } else {
        Control::Resume(stage.filter(|_| !already_approved))
    };
    let claim = if already_approved && current["workflow"]["phase"] == "waiting_approval" {
        Err("already_running")
    } else {
        store.control(&snapshot, action)
    };
    match claim {
        Ok(claim) => {
            out["pid"] = attach(&store, root, dir, &claim)?.into();
            if rerun {
                out["execution_seq"] = claim["execution_seq"].clone();
                out["from_stage"] = from.into();
                out["reset_stages"] = claim["reset_stages"].clone();
                out["preserved_stages"] = def
                    .stages()
                    .iter()
                    .map(|s| &s["key"])
                    .filter(|k| {
                        !claim["reset_stages"]
                            .as_array()
                            .is_some_and(|r| r.contains(k))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
                    .into();
            }
        }
        Err("already_running") if rerun => {
            return Err("Flow is currently running; cancel it before rerunning.".into());
        }
        Err("already_running") if current["status"] == "running" || already_approved => {
            if let Some(key) = stage
                && !already_approved
            {
                store.control(&snapshot, Control::Approve(key))?;
            }
            out["already_running"] = true.into();
            if already_approved {
                out["already_approved"] = true.into();
            }
        }
        Err("unknown_stage") => return Err(format!("Unknown stage \"{from}\".").into()),
        Err("verify_gate_blocked") => {
            let task = snapshot["evidence"]["approvals"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|entry| entry["waiting_stage"]["key"].as_str() == stage)
                .and_then(|entry| entry["verify_gate_blocked"].as_str())
                .unwrap_or_default();
            return Err(format!(
                "verify_gate_blocked: missing, failed or stale verification for {task}"
            )
            .into());
        }
        Err(why) => return Err(why.into()),
    }
    if a.flag("json") {
        println!("{out}");
    } else if a.flag("wait") {
        let timeout = a
            .get("timeout")
            .or_else(|| current["timeout"].as_str())
            .unwrap_or("120m");
        let budget = lifecycle::resolve_wait_budget_ms(&json!(timeout), lifecycle::WAIT_GRACE_MS)?;
        return wait_single(root, id, budget, true);
    } else if rerun {
        println!(
            "Workflow {id} rerun from stage \"{from}\" (execution {}).",
            out["execution_seq"]
        );
    } else {
        println!("Workflow {id} resumed ({}).", stage.unwrap_or("running"));
    }
    Ok(0)
}

pub(super) fn run(a: &Args, action: &str) -> CliResult {
    let id = a
        .pos
        .get(1)
        .map(String::as_str)
        .or_else(|| a.get("id"))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("`flow {action}` requires `<flow-id>`"))?;
    if action == "rerun" && a.get("from").is_none_or(str::is_empty) {
        return Err("`flow rerun` requires `--from <stage>`".into());
    }
    let home = paths(a).home;
    let found = match Workspace::open(&home, &root()?, None)?.lookup_job(Some(id)) {
        Err(e) if e.category == ErrorCategory::NotFound => {
            return flow_inspect::unknown_flow(a, id);
        }
        res => res?,
    };
    if found.job["target"] != "flow" {
        return Err(format!("Job \"{id}\" is not a staged checkpointed workflow.").into());
    }
    let mut dirs = vec![trajectory(&found.root)?];
    for item in Workspace::open(&home, &found.root, None)?.resolve_family_trajectories()? {
        if !dirs.contains(&item.trajectory_dir) {
            dirs.push(item.trajectory_dir);
        }
    }
    if action == "cancel" {
        cancel(a, &found.job, &dirs)
    } else {
        resume(a, action, &found.job, &found.root, &dirs)
    }
}
