//! The control planner binds each launch to the selected execution. Only the worker is spawned.
use super::{
    dispatch, failure, invalid, iso_time, now_ms, paths, policy, text, workspace, worktree,
};
use crate::mcp::{core_error, env_value, sha256};
use braid_core::{
    dispatch::{Plan, Scope, Start},
    retention::worktree::ManagedRepo,
    store::policy_store,
};
use braid_runtime::{drivers, targets};
use serde_json::{Value, json};
use std::{
    env, fs,
    hash::{BuildHasher, RandomState},
    io,
    path::Path,
    process::{Command, Stdio},
    thread,
};

fn spawn(job: &Value) -> io::Result<()> {
    let log = Path::new(text(&job["log_file"]));
    if log.is_symlink() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(log)?;
    let cfg = paths();
    let mut cmd = Command::new(env::current_exe()?);
    cmd.args(["_worker", text(&job["id"])])
        .current_dir(text(&job["cwd"]))
        .env("BRAID_HOME", cfg.home)
        .env("BRAID_CALLER_HOST", "codex")
        .env_remove("BRAID_CALLER_SESSION_ID")
        .stdin(Stdio::null())
        .stdout(file.try_clone()?)
        .stderr(file);
    if let Some(path) = cfg.explicit {
        cmd.env("BRAID_CONFIG", path);
    }
    if let Some(id) = job["caller_session_id"].as_str() {
        cmd.env("BRAID_CALLER_SESSION_ID", id);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    // Losing the reaper after spawn must never cause a second launch.
    let _ = thread::Builder::new().spawn(move || child.wait());
    Ok(())
}

fn start(plan: &Plan, job: &Value) -> Start {
    let root = Path::new(text(&plan.spec()["root"]));
    let home = paths().home;
    if let Ok(Some(common)) = workspace::git_common_dir(root)
        && let Ok(dir) = workspace::workspace_trajectory_dir(&home, root)
        && policy_store::register_repo_trajectory(
            &home,
            &common,
            root,
            &dir,
            text(&job["started_at"]),
        )
        .is_err()
    {
        return Start::NotStarted;
    }
    match spawn(job) {
        Ok(()) => Start::Started(job.clone()),
        Err(_) => Start::NotStarted,
    }
}

fn steer_error(reason: &str) -> Value {
    json!({"ok":false,"status":if reason=="forbidden" {403} else {409},"code":reason,"reason":reason})
}

// Receipts are still readable after a workspace is removed; never re-resolve via a sibling repo.
pub(super) fn receipt(state: &Value, job: &Value, p: &Value) -> Value {
    if text(&p["operationId"]).is_empty() || text(&p["executionId"]).is_empty() {
        return steer_error("invalid_id");
    }
    let mut rows = state["steer_receipts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| {
            r["job_id"] == job["id"]
                && r["trajectory_id"] == p["trajectoryId"]
                && r["execution_id"] == p["executionId"]
                && r["operation_id"] == p["operationId"]
        });
    let Some(row) = rows.next() else {
        return steer_error("receipt_not_found");
    };
    if rows.next().is_some() {
        return steer_error("ambiguous_operation");
    }
    let field = |key: &str, fallback: &str| {
        job["root_caller"][key]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| text(&job[fallback]))
            .trim()
    };
    let host = policy::normalize_host_id(field("host", "caller_host"));
    let sid = field("session_id", "caller_session_id");
    let owner = json!([host, (!sid.is_empty()).then_some(sid)]);
    if row["owner_id"] != sha256(owner.to_string().as_bytes()) {
        return steer_error("forbidden");
    }
    let mut view = json!({});
    for k in [
        "job_id",
        "trajectory_id",
        "execution_id",
        "operation_id",
        "progress",
        "method",
        "reason",
        "updated_at",
        "continued_job_id",
        "original_status",
        "exit_verified_at",
    ] {
        if let Some(value) = row.get(k) {
            view[k] = value.clone();
        }
    }
    if row["progress"] == "stopped" && row["no_effect"] == true {
        view["can_retry"] = true.into();
    }
    json!({"ok":true,"claimed":false,"receipt":view})
}

fn steer(scope: &Scope, p: &Value, child: &str, preview: bool) -> Value {
    let request = json!({"jobId":p["id"],"trajectoryId":p["trajectoryId"],"executionId":p["executionId"],
        "operationId":p["operationId"],"prompt":p["prompt"],"previewId":p["previewId"],"confirmedWorkerId":p["confirmedWorkerId"]});
    let result = if preview {
        dispatch::preview_steer(scope, &request)
    } else {
        // No native injection capability is advertised; core owns the verified cancel/continue claim.
        dispatch::execute_steer(scope, &request, child, |_, _| Value::Null, start)
            .map(|row| json!({"ok":true,"receipt":row}))
    };
    result.unwrap_or_else(|e| {
        steer_error(match e.category {
            braid_core::ErrorCategory::Unauthorized => "forbidden",
            braid_core::ErrorCategory::CapabilityUnavailable => "resume_unsupported",
            braid_core::ErrorCategory::StaleEvidence => "stale_execution",
            braid_core::ErrorCategory::InvalidInput => "invalid_input",
            _ => "state_unavailable",
        })
    })
}

pub(super) fn run(
    action: &str,
    p: &Value,
    root: &Path,
    session: Option<&str>,
    job: &Value,
) -> Result<Value, String> {
    let target = if matches!(action, "send" | "handoff")
        || (action == "fork" && !text(&p["to"]).is_empty())
    {
        text(&p["to"]).trim().to_ascii_lowercase()
    } else {
        text(&job["target"]).to_owned()
    };
    let available =
        drivers::is_valid_target(&target) && targets::resolve_target_binary(&target).is_some();
    let (branch, managed) = worktree::checkout(root);
    let mut facts = json!({"host":"codex","sessionId":session,"global":session.is_none(),"canSteer":true,
        "branch":branch,"worktreeMatch":managed,"available":available.then_some(&target).into_iter().collect::<Vec<_>>(),
        "routingDepth":env_value("BRAID_ROUTING_DEPTH").and_then(|v| v.parse::<u64>().ok()),
        "disableDshIsolation":env_value("BRAID_DSH_ISOLATE_SESSIONS").as_deref()==Some("0")});
    if target == "dsh"
        && let Some(id) = job["conversation_id"].as_str()
    {
        let isolated = drivers::try_resolve_dsh_session_isolation(
            root,
            Some(id),
            job["dsh_session_isolated"].as_bool(),
        )?;
        facts["dshStores"] = json!({(id):{"isolated":isolated,"legacy":!isolated}});
    }
    let cfg = paths();
    let stamp = iso_time(now_ms() as i64);
    let mut scope = Scope::new(&cfg.home, root, &stamp, facts).map_err(core_error)?;
    scope.entry = dispatch::Entry::Control;
    if cfg.explicit.is_some() {
        scope.config = policy::load_effective_config(&cfg, Some(root), true).map_err(core_error)?;
    }
    let date: String = stamp[2..19].chars().filter(char::is_ascii_digit).collect();
    let suffix = RandomState::new().hash_one(std::process::id()) & 0xffffff;
    let child = format!("{target}-{date}-{suffix:06x}");
    let planner = match action {
        "steer" | "steer:preview" => {
            return Ok(steer(&scope, p, &child, action == "steer:preview"));
        }
        "send" => dispatch::dispatch_send,
        "continue" => dispatch::continue_job,
        "restart" => dispatch::dispatch_restart,
        "handoff" => dispatch::dispatch_handoff,
        "fork" => dispatch::dispatch_fork,
        _ => return Err("Unknown board action.".into()),
    };
    // Do not pass browser-supplied caller, cwd, permissions, flags or config to a recovery plan.
    let mut request = if action == "send" {
        p.clone()
    } else {
        json!({"id":job["id"],"trajectoryId":p["trajectoryId"],"executionId":p["executionId"],
            "recoveryRevision":p["recoveryRevision"],"to":target,"prompt":p["prompt"],"readonly":p["readonly"],
            "timeout":p["timeout"],"model":p["model"],"effort":p["effort"]})
    };
    let tree = request
        .as_object_mut()
        .unwrap()
        .remove("worktree")
        .unwrap_or_else(|| {
            if action == "fork" {
                p["worktree"].clone()
            } else {
                Value::Null
            }
        });
    let mut plan = match planner(&scope, &request, &child) {
        Ok(plan) => plan,
        Err(e) => return Ok(failure(e)),
    };
    let mut created = None;
    if !tree.is_null() && tree != false {
        let name = if tree == true || tree == "auto" {
            format!("wt-{suffix:06x}")
        } else {
            text(&tree).trim().to_owned()
        };
        let base = if action == "fork" {
            let Some(base) = [
                &p["baseCommit"],
                &p["base_commit"],
                &job["end_head"],
                &job["base_head"],
            ]
            .into_iter()
            .filter_map(Value::as_str)
            .find(|s| !s.is_empty()) else {
                return Ok(invalid("Missing fork base commit."));
            };
            Some(base)
        } else {
            None
        };
        let relative = Path::new(text(&plan.spec()["cwd"]))
            .strip_prefix(root)
            .map_err(|_| "Invalid worktree cwd")?;
        fs::create_dir_all(&cfg.home).map_err(|e| e.to_string())?;
        let repo = ManagedRepo::open(&cfg.home, root).map_err(|e| e.to_string())?;
        let mirror = action == "fork" && (p["mirrorEnv"] == true || p["mirror_env"] == true);
        let tree = repo
            .plan_worktree_create(&name, base, relative, mirror)
            .map_err(|e| e.to_string())?;
        let receipt = repo.create(&tree).map_err(|e| e.to_string())?;
        scope.facts["worktree"] = json!(tree);
        request["worktree"] = name.into();
        request["baseCommit"] = scope.facts["worktree"]["base_commit"].clone();
        created = Some((repo, receipt));
    }
    let mut started = false;
    let result = (|| {
        if created.is_some() {
            plan = planner(&scope, &request, &child)?;
        }
        dispatch::launch(&scope, plan, |plan, job| {
            let outcome = start(plan, job);
            started = !matches!(outcome, Start::NotStarted);
            outcome
        })
    })();
    let record = match result {
        Ok(record) => record,
        Err(e) => {
            if !started
                && let Some((repo, receipt)) = created
                && !repo.rollback_unstarted(&receipt, true).is_ok_and(|r| r.ok)
            {
                return Err("Worktree rollback incomplete.".into());
            }
            return Ok(failure(e));
        }
    };
    let mut out = json!({"ok":true,"job_id":record["id"]});
    for key in [
        "target",
        "status",
        "readonly",
        "permissions",
        "model",
        "effort",
        "timeout",
        "started_at",
        "thread_id",
        "worktree_path",
        "worktree_branch",
        "worktree_base_commit",
        "continued_from",
        "restarted_from",
        "handed_off_from",
        "forked_from",
    ] {
        if let Some(v) = record.get(key) {
            out[key] = v.clone();
        }
    }
    if matches!(action, "handoff" | "fork") {
        out["from_target"] = job["target"].clone();
    }
    out["job"] = record;
    Ok(out)
}
