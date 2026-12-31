//! Fresh host facts for full detail and recovery authorization. Never use the card cache here.
use super::super::{context, dispatch::probe_worktree, time::epoch, workflow};
use super::{
    Control,
    artifacts::{check_process, file_path, read_json, read_text},
    digest, dispatch, home, host_probes, list, observation, policy, text, timestamp, workspace,
};
use braid_runtime::{delivery::callbacks::callback_target_fingerprint, drivers, targets};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

fn forbidden(job: &Value, ctx: &Control) -> bool {
    let root = job["root_caller"]["session_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&job["caller_session_id"]));
    !host_probes::is_job_visible_to_host(job, Some(ctx.host))
        || ctx
            .session
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty() && s != root.trim())
}

fn worker_facts(row: &Value) -> Value {
    let job = &row["job"];
    let check = &row["inspection"]["worker_check"];
    let mut facts = json!({});
    if check.is_object() {
        facts["worker_check"] = check.clone();
    } else if job["status"] != "done" || !job["cancel_requested_at"].is_null() {
        facts["worker_check"] = check_process(&job["pid"], &job["worker_identity"]);
    }
    if !job["target_pid"].is_null()
        && matches!(text(&facts["worker_check"]["state"]), "exited" | "reused")
    {
        facts["target_check"] = check_process(&job["target_pid"], &job["target_identity"]);
    }
    facts
}

fn descendants(rows: &[Value], id: &str) -> Vec<Value> {
    let mut visited = HashSet::from([id]);
    loop {
        let before = visited.len();
        for row in rows {
            let j = &row["job"];
            if visited.contains(text(&j["parent_job_id"])) || visited.contains(text(&j["flow_id"]))
            {
                visited.insert(text(&j["id"]));
            }
        }
        if before == visited.len() {
            break;
        }
    }
    visited.remove(id);
    rows.iter()
        .filter(|row| visited.contains(text(&row["job"]["id"])))
        .map(|row| {
            let mut child = worker_facts(row);
            child["job"] = row["job"].clone();
            child
        })
        .collect()
}

fn session_busy(row: &Value) -> bool {
    let job = &row["job"];
    let target = &job["target_pid"];
    if job["status"] == "running"
        || job["reason"] == "incomplete_teardown"
        || (!job["tree_cleanup"].is_null() && job["tree_cleanup"]["confirmed"] != true)
        || (target.is_null()
            && !job["execution_started_at"].is_null()
            && job["reason"] != "launch_error")
        || (!target.is_null() && target.as_u64().is_none_or(|n| n <= 1))
        || (!job["target_identity"].is_null()
            && (target.is_null() || job["target_identity"]["pid"] != *target))
    {
        return true;
    }
    if job["cancel_requested_at"].is_null()
        && (job["status"] == "done" || (target.is_null() && job["status"] != "canceled"))
    {
        return false;
    }
    if job["tree_cleanup"]["confirmed"] == true && job["worker_check"]["state"] == "reused" {
        return false;
    }
    let checks = worker_facts(row);
    let gone = |k: &str| matches!(text(&checks[k]["state"]), "exited" | "reused");
    !gone("worker_check") || (!target.is_null() && !gone("target_check"))
}

fn callbacks(config: &Value) -> Value {
    let cfg = &config["callbacks"];
    let mut out = json!({"events":cfg["events"],"fingerprints":{}});
    for (kind, field) in [("command", "command"), ("webhook", "webhookUrl")] {
        let target = text(&cfg[field]).trim();
        if !target.is_empty() {
            out["fingerprints"][kind] =
                callback_target_fingerprint(kind, target, cfg["webhookIdempotent"] == true).into();
        }
    }
    out
}

fn launch_facts(rows: &[Value], index: usize, dir: &Path, facts: &mut Value) {
    let job = &rows[index]["job"];
    let cwd = Path::new(text(&job["cwd"]));
    let Ok(root) = workspace::repo_root(cwd, None) else {
        return;
    };
    if !workspace::workspace_trajectory_dir(&home(), &root).is_ok_and(|p| p == dir) {
        return;
    }
    facts["workspace_match"] = true.into();
    if let Ok(cfg) = policy::load_effective_config(&context::paths(), Some(&root), true) {
        facts["callbacks"] = callbacks(&cfg.config);
        facts["config"] = cfg.config;
    } else {
        facts["config_unavailable"] = true.into();
    }
    if job["target"] == "flow"
        || job["workflow"].is_object()
        || job["flow_id"].is_string()
        || job["workflow_task"].is_object()
    {
        return;
    }

    let path = dir.join("state.json");
    let Some(state) = (!path.is_symlink())
        .then(|| fs::read(&path).ok())
        .flatten()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        facts["state_unavailable"] = true.into();
        return;
    };
    let jobs = list(&state["jobs"]);
    if jobs.iter().find(|j| j["id"] == job["id"]) != Some(job) {
        facts["workspace_match"] = false.into();
        return;
    }
    let pending = &state["pending_followups"];
    facts["state_unavailable"] = json!(!pending.is_null() && !pending.is_array());
    let execution = dispatch::execution_id(job);
    facts["operation_busy"] = json!(list(pending).iter().any(|p| p.is_null()
        || (p["job_id"] == job["id"]
            && p["execution_id"] == execution
            && check_process(&p["dispatcher_pid"], &Value::Null)["state"] != "exited")));
    facts["successor_exists"] = json!(
        jobs.iter()
            .any(|j| j["continued_from"] == job["id"] || j["restarted_from"] == job["id"])
    );
    let session = text(&job["conversation_id"]);
    facts["session_busy"] = json!(
        !session.is_empty()
            && rows.iter().enumerate().any(|(i, row)| i != index
                && row["job"]["target"] == job["target"]
                && row["job"]["conversation_id"] == session
                && session_busy(row))
    );

    let target = text(&job["target"]);
    let mut caps = policy::registry()["agents"][target]["capabilities"].clone();
    if !caps.is_object() {
        return;
    }
    caps["efforts"] = policy::efforts_for_target(target, text(&job["model"]));
    facts["capabilities"] = caps;
    facts["binary_available"] = json!(
        targets::resolve_target_binary(target)
            .is_some_and(|p| targets::is_executable_file(Path::new(&p), true))
    );
    facts["cwd_available"] = json!(cwd.is_dir() && fs::read_dir(cwd).is_ok());
    probe_worktree(&root, job, facts, false);
    facts["worktree_match"] = json!(
        facts["worktreeMatch"] == true
            && Path::new(text(&job["worktree_path"])) == root
            && (text(&job["worktree_name"]).is_empty()
                || job["worktree_name"] == super::name(&root))
            && (text(&job["worktree_branch"]).is_empty()
                || job["worktree_branch"] == facts["branch"])
    );
    if target == "dsh"
        && !job["dsh_session_isolated"].is_boolean()
        && host_probes::is_safe_session_id(session)
    {
        facts["dsh_ambiguous"] =
            json!(drivers::try_resolve_dsh_session_isolation(&root, Some(session), None).is_err());
    }
}

fn trace(job: &Value, dir: &Path) -> Option<Value> {
    let id = text(&job["id"]);
    if id.contains(['/', '\\', ':', '\0']) {
        return None;
    }
    let data = read_json(&dir.join("jobs").join(format!("{id}.trace.json")))?;
    let origin = epoch(&data["startedAt"])
        .or_else(|| epoch(&job["started_at"]))
        .unwrap_or_default();
    let end = epoch(&data["finishedAt"])
        .or_else(|| epoch(&job["finished_at"]))
        .unwrap_or(origin);
    let mut total = (end - origin).max(1);
    let mut steps = vec![];
    for s in list(&data["steps"]).iter().take(60) {
        let start = epoch(&s["startedAt"]).unwrap_or(origin);
        let stop = epoch(&s["finishedAt"]).unwrap_or(start);
        let offset = if origin > 0 {
            (start - origin).max(0)
        } else {
            0
        };
        let duration = s["durationMs"].as_i64().unwrap_or(stop - start).max(0);
        total = total
            .max(stop - origin)
            .max(offset.saturating_add(duration));
        let stage = s["stage"]
            .as_str()
            .or_else(|| s["kind"].as_str())
            .unwrap_or("step");
        steps.push(json!({"stage":stage,"role":s["role"],"target":s["target"],"model":s["model"],
            "status":s["status"].as_str().unwrap_or("done"),"job_id":s["jobId"],"offset_ms":offset,"duration_ms":duration}));
    }
    let name = data["flowName"]
        .as_str()
        .or_else(|| job["model"].as_str())
        .unwrap_or("flow");
    (!steps.is_empty()).then(|| json!({"flow_name":name,"total_ms":total,"steps":steps}))
}

pub(super) fn populate(ctx: &Control, rows: &mut [Value], index: usize) {
    let row = &rows[index];
    let job = &row["job"];
    let dir = home().join("trajectories").join(text(&row["trajectory"]));
    let inspection = &row["inspection"];
    let mut facts = worker_facts(row);
    facts["observed_at"] = timestamp().into();
    facts["cwd"] = json!(ctx.workspace);
    facts["spec"] = row["spec"].clone();
    facts["result_exists"] = json!(row["result"].is_string());
    if let Some(meta) = row.get("final") {
        facts["final"] = meta.clone();
    }
    if !inspection["cancel_requested_at"].is_null() {
        facts["cancel_marker"] = inspection["cancel_requested_at"].clone();
    }
    if forbidden(job, ctx) {
        facts["scope"] = "forbidden".into();
    }
    facts["descendants"] = Value::Array(descendants(rows, text(&job["id"])));
    if facts["scope"].is_null() && inspection["status"] != "running" {
        launch_facts(rows, index, &dir, &mut facts);
    }
    let log = file_path(&dir, &job["log_file"]);
    facts["log_bytes"] = json!(log.and_then(|p| p.metadata().ok()).map(|m| m.len()));
    let mut extra = json!({"log":log.and_then(|p| read_text(p,4096,true))});
    if job["target"] == "flow" {
        extra["flow_trace"] = trace(job, &dir).unwrap_or_default();
        let root = Path::new(text(&row["workspace_root"]));
        if workspace::workspace_trajectory_dir(&home(), root).is_ok_and(|p| p == dir) {
            let approval = workflow::approval(&dir, root, job);
            if approval["approvals"].is_array() {
                facts["approval_revision"] =
                    digest::hash(approval["approvals"].to_string().as_bytes())[..16].into();
                facts["approvals"] = approval["approvals"].clone();
                extra["workflow_approval_evidence"] = approval;
            }
        }
    }
    let seq = job["workflow"]["execution_seq"].as_u64().unwrap_or(1);
    let current = |v: &Value| v["execution_seq"].as_u64().unwrap_or(1) == seq;
    let mut enriched = job.clone();
    if current(&row["final"]) && inspection["status"] != "running" {
        for key in ["reason", "finished_at", "verification"] {
            if enriched[key].is_null() || (key == "verification" && !current(&enriched[key])) {
                enriched[key] = row["final"][key].clone();
            }
        }
    }
    if enriched["verification"].is_object() {
        let live = workflow::live(std::slice::from_ref(&enriched), "");
        extra["fingerprint"] = live[text(&job["cwd"])].clone();
    }
    extra["diagnostics"] = observation::diagnostic_packet(&enriched, &facts);
    if let Some(receipts) = enriched["callback_receipts"].as_array_mut() {
        receipts.retain(current);
    }
    extra["recovery"] = observation::recovery_evidence(&enriched, &facts);
    if let Value::Object(map) = extra {
        rows[index].as_object_mut().unwrap().extend(map);
    }
}
