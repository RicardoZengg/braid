//! Bind a planned turn to its worker. The worker waits for the PID-bearing record before
//! executing, so neither the spec nor a spawned process alone authorizes a turn.
use super::{Plan, Scope, validate_target};
use crate::{CliResult, commands::steer, home, spawn_worker, text, timestamp, trajectory};
use braid_core::{
    dispatch::execution_id,
    lock,
    reader::{
        state,
        workspace::{Workspace, git_common_dir},
    },
    store::{
        claims::{self, Steer},
        jobs, policy_store,
    },
};
use braid_runtime::drivers;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

fn specification(scope: &Scope, plan: Plan, steer: Option<(&Value, &str)>) -> CliResult<Value> {
    let mut spec = plan.spec().clone();
    let target = text(&plan.spec()["target"]);
    validate_target(scope, target)?;
    let facts = &scope.facts;
    let prior = &facts["prior"];
    // The worker captures the live branch and dirty paths when it constructs the envelope.
    spec.as_object_mut().unwrap().remove("envelope");
    if facts["explicitWritable"] == true {
        spec["readonly"] = false.into();
    }
    if spec["stall_timeout"].is_null() {
        let cfg = &scope.config.config;
        spec["stall_timeout"] = cfg["defaults"][target]["stallTimeout"]
            .as_str()
            .or_else(|| cfg["timeouts"]["stall"].as_str())
            .into();
    }
    if target == "dsh" && spec["conversation_id"].is_string() {
        spec["dsh_session_isolated"] = drivers::try_resolve_dsh_session_isolation(
            Path::new(text(&spec["root"])),
            spec["conversation_id"].as_str(),
            prior["dsh_session_isolated"].as_bool(),
        )?
        .into();
    }
    if let Some((source, op)) = steer {
        if spec["continued_from"] != source["id"]
            || spec["conversation_id"] != source["conversation_id"]
            || spec["permissions"] != source["permissions"]
            || spec["readonly"] != source["readonly"]
        {
            return Err("Steer launch context changed".into());
        }
        for key in [
            "caller_host",
            "caller_session_id",
            "caller_session_title",
            "root_caller",
            "parent_job_id",
            "flow_id",
        ] {
            if let Some(val) = source.get(key) {
                spec[key] = val.clone();
            } else {
                spec.as_object_mut().unwrap().remove(key);
            }
        }
        spec["steer_operation_id"] = op.into();
        spec["steer_execution_id"] = execution_id(source).into();
    } else {
        spec["caller_host"] = facts["host"].clone();
        if prior.is_null() || spec["forked_from"].is_string() {
            spec["root_caller"]["host"] = facts["host"].clone();
        }
        if !facts["flow_id"].is_null() {
            spec["flow_id"] = facts["flow_id"].clone();
        }
    }
    spec["binary"] = facts["binaries"][target].clone();
    spec["explicit_config_path"] = facts["explicitConfigPath"].clone();
    spec["created_at"] = timestamp().into();
    Ok(spec)
}

fn record(spec: &Value, pid: u32) -> Value {
    let mut job = spec.clone();
    let fields = job.as_object_mut().unwrap();
    for key in [
        "root",
        "prompt",
        "binary",
        "env",
        "explicit_config_path",
        "created_at",
    ] {
        fields.remove(key);
    }
    for key in ["continued_from", "restarted_from"] {
        if fields[key].is_null() {
            fields.remove(key);
        }
    }
    job["pid"] = pid.into();
    job["worker_identity"] = Value::Null;
    job["started_at"] = timestamp().into();
    job["status"] = "running".into();
    job
}

// CLI users may restart an earlier turn even after a successful continuation. The core's
// single-successor claim is for exclusive operations; check steer ownership and publish
// the ordinary follow-up together under state.lock, before the worker can run.
fn commit_followup(
    dir: &Path,
    prior: &Value,
    spec: &Value,
    spawn: impl FnOnce() -> CliResult<Value>,
) -> CliResult<Value> {
    let id = text(&spec["id"]);
    let execution = execution_id(prior);
    lock::update_trajectory_state(dir, Default::default(), |raw| {
        let current = state::decode_state(&serde_json::to_vec(raw)?)
            .map_err(|_| io::Error::other("Invalid trajectory state"))?;
        let jobs = current["jobs"].as_array().unwrap();
        let mut sources = jobs.iter().filter(|j| j["id"] == prior["id"]);
        if !sources.next().is_some_and(|j| {
            jobs::same_target_execution(j, prior)
                && steer::same_source(j, prior)
                && j["status"] == prior["status"]
        }) || sources.next().is_some()
            || jobs.iter().any(|j| {
                j["id"] == id
                    || (spec["continued_from"].is_string()
                        && j["target"] == prior["target"]
                        && j["conversation_id"] == prior["conversation_id"]
                        && matches!(text(&j["status"]), "running" | "queued"))
            })
        {
            return Err(io::Error::other("Source execution changed"));
        }
        for key in ["steer_receipts", "pending_followups"] {
            if current[key].is_null() {
                continue;
            }
            let rows = current[key]
                .as_array()
                .ok_or_else(|| io::Error::other("Invalid follow-up state"))?;
            for row in rows {
                if row["reserved_job_id"] == id
                    || row["child_id"] == id
                    || (row["job_id"] == prior["id"]
                        && row["execution_id"] == execution
                        && !steer::released(row)
                        && row["progress"] != "injected")
                {
                    return Err(io::Error::other(
                        "Steer operation already claimed this execution; check its receipt.",
                    ));
                }
            }
        }
        // No competing steer can claim the source between this check and publication.
        let mut job = spawn().map_err(|err| io::Error::other(err.message))?;
        for (field, suffix) in [
            ("spec_file", "spec.json"),
            ("log_file", "log"),
            ("events_file", "events.jsonl"),
            ("progress_file", "progress.json"),
            ("result_file", "result.md"),
        ] {
            job[field] = json!(dir.join("jobs").join(format!("{id}.{suffix}")));
        }
        raw["jobs"].as_array_mut().unwrap().push(job.clone());
        Ok(Some(job))
    })?
    .ok_or_else(|| "Follow-up not registered".into())
}

fn start(scope: &Scope, plan: Plan, steer: Option<(&Value, &str)>) -> CliResult<Value> {
    let spec = specification(scope, plan, steer)?;
    let root = Path::new(text(&spec["root"]));
    let cwd = Path::new(text(&spec["cwd"]));
    let id = text(&spec["id"]);
    let dir = trajectory(root)?;
    let files = dir.join("jobs");
    let home = home();
    Workspace::open(&home, root, None)?.load_state()?;
    fs::create_dir_all(&files)?;
    if let Some(common) = git_common_dir(root)? {
        policy_store::register_repo_trajectory(
            &home,
            &common,
            root,
            &dir,
            text(&spec["created_at"]),
        )?;
    }
    let file = files.join(format!("{id}.spec.json"));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut out = opts.open(&file)?;
    let written = writeln!(out, "{spec:#}").and_then(|()| out.sync_all());
    drop(out);
    let mut child = None;
    let mut spawn = || -> CliResult<Value> {
        let worker = spawn_worker("_worker", id, cwd, &files.join(format!("{id}.log")))?;
        let job = record(&spec, worker.id());
        child = Some(worker);
        Ok(job)
    };
    let result = written.map_err(Into::into).and_then(|()| {
        if let Some((prior, op)) = steer {
            claims::settle_steer(&dir, prior, op, Steer::Continued(spawn()?), &timestamp())
                .map_err(Into::into)
        } else if spec["continued_from"].is_string() || spec["restarted_from"].is_string() {
            commit_followup(&dir, &scope.facts["prior"], &spec, spawn)
        } else {
            jobs::register_job(&dir, Some(root), spawn()?).map_err(Into::into)
        }
    });
    if result.is_ok() {
        crate::commands::usage_prune::apply_retention(&home, &dir, &scope.config.config);
    }
    if result.is_err() {
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_file(file);
    }
    result
}

pub(crate) fn launch(scope: &Scope, plan: Plan) -> CliResult<Value> {
    start(scope, plan, None)
}

pub(crate) fn launch_steer(scope: &Scope, plan: Plan, prior: &Value, op: &str) -> CliResult<()> {
    start(scope, plan, Some((prior, op)))?;
    Ok(())
}
