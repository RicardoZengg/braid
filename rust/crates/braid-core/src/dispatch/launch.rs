use super::*;
use crate::{
    lock, observation,
    store::{
        claims::{self, Steer},
        jobs, policy_store,
    },
};

/// The host starts the registered worker exactly once. Transport loss is not NotStarted.
pub enum Start {
    Started(Value),
    NotStarted,
    Unknown,
}

fn record(s: &Scope, p: &Plan) -> Value {
    let mut j = p.spec.clone();
    for k in ["root", "prompt", "envelope"] {
        j.as_object_mut().unwrap().remove(k);
    }
    j["started_at"] = s.at.clone().into();
    j["status"] = "running".into();
    j
}

/// Register first: another dispatcher cannot obtain the same child, even while the
/// worker is starting. The worker receives a complete spec, never a partially written one.
pub(super) fn activate(
    s: &Scope,
    p: &Plan,
    steer: Option<&str>,
    start: impl FnOnce(&Plan, &Value) -> Start,
) -> StoreResult<Value> {
    let id = text(&p.spec["id"]);
    let root = Path::new(text(&p.spec["root"]));
    let dir = workspace::workspace_trajectory_dir(&s.home, root)?;
    let files = dir.join("jobs");
    require(
        !dir.is_symlink() && !files.is_symlink() && !dir.join("state.json").is_symlink(),
        DENIED,
    )?;
    fs::create_dir_all(&files).map_err(|_| FAILED)?;
    let spec_file = files.join(format!("{id}.spec.json"));
    require(
        !spec_file.try_exists().map_err(|_| FAILED)? && !spec_file.is_symlink(),
        STALE,
    )?;
    let child = record(s, p);
    if let Some(op) = steer {
        claims::settle_steer(&dir, &p.source, op, Steer::Continued(child), &s.at)?;
    } else if matches!(
        p.action,
        Action::Continue | Action::Restart | Action::Handoff
    ) {
        let op = p.request["operationId"].as_str().unwrap_or(id);
        require(valid_id(op), INVALID)?;
        let claim = claims::claim_followup(&dir, &p.source, op, id, &s.at)?;
        require(claim.claimed, STALE)?;
        let current = s.read()?;
        let prior = lookup(&current, text(&p.source["id"]))?;
        if prior != &p.source
            || plan::conflicts(s, &current, prior, p.action == Action::Continue).is_err()
        {
            claims::settle_followup(&dir, &p.source, op, None)?;
            return Err(STALE);
        }
        claims::settle_followup(&dir, &p.source, op, Some(child))?;
    } else {
        jobs::register_job(&dir, Some(root), child)?;
    }
    let state = state::load_state(&dir)?;
    let job = lookup(&state, id)?;
    let result = if lock::write_atomic(&spec_file, p.spec.to_string().as_bytes()).is_err() {
        Start::NotStarted
    } else {
        start(p, job)
    };
    let observed = state::load_state(&dir).map_err(|_| UNKNOWN)?;
    let current = lookup(&observed, id).map_err(|_| UNKNOWN)?;
    require(jobs::same_execution(current, job), UNKNOWN)?;
    let started = current["pid"].is_u64()
        || current["worker_started_at"].is_string()
        || current["execution_started_at"].is_string();
    let actual = match result {
        Start::Started(actual) => actual,
        _ if started => current.clone(),
        Start::Unknown => return Err(UNKNOWN),
        Start::NotStarted => {
            jobs::publish_result(
                &dir,
                job,
                &jobs::Report {
                    status: "error",
                    reason: Some("launch_error"),
                    finished_at: &s.at,
                    ..Default::default()
                },
            )?;
            return Err(FAILED);
        }
    };
    // A broken isolation promise after dispatch is an applied failure, not a free slot.
    for actual in [&actual, current] {
        require(
            [
                "id",
                "target",
                "readonly",
                "permissions",
                "cwd",
                "worktree_path",
                "worktree_branch",
                "worktree_base_commit",
            ]
            .iter()
            .all(|k| actual[k] == job[k]),
            CoreError {
                effect: EffectState::Applied,
                ..DENIED
            },
        )?;
    }
    Ok(actual)
}

/// One execution boundary for CLI, control, flow spawn and recovery. Re-select even
/// for --last, so an intervening turn cannot be silently substituted for the preview.
pub fn launch(
    s: &Scope,
    p: Plan,
    start: impl FnOnce(&Plan, &Value) -> Start,
) -> StoreResult<Value> {
    let fresh = plan::plan(s, p.action, &p.request, text(&p.spec["id"]))?;
    require(fresh.spec == p.spec && fresh.source == p.source, STALE)?;
    activate(s, &fresh, None, start)
}

pub fn dispatch_auto(
    s: &Scope,
    q: &Value,
    id: &str,
    start: impl FnOnce(&Plan, &Value) -> Start,
) -> StoreResult<Value> {
    require(q["execute"] == true && s.entry == Entry::Cli, DENIED)?;
    plan::prompt(&q["prompt"], false)?;
    let now = time::epoch(&json!(s.at)).ok_or(INVALID)? as u64;
    let mut request = q.clone();
    request["callerHost"] = s.facts["host"].clone();
    request["sessionId"] = s.facts["sessionId"].clone();
    request["sessionKey"] = Value::Null;
    let cwd = q["cwd"].as_str().map_or(s.root.as_path(), Path::new);
    plan::check_cwd(cwd, &s.root)?;
    let mut routing = match fs::read(s.home.join("routing-state.json")) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map_err(|_| CORRUPT)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(_) => return Err(FAILED),
    };
    if let Some(sessions) = routing["sessions"].as_object_mut() {
        sessions.retain(|_, v| {
            v["updated_at"]
                .as_u64()
                .is_some_and(|t| t.saturating_add(86400000) > now)
        });
    }
    let key = s.trajectory()?.rsplit('-').next().ok_or(INVALID)?;
    let facts = json!({"config":s.config.config,"env":{"BRAID_ROUTING_DEPTH":s.facts["routingDepth"]},"agentSpecs":policy::registry()["agents"],"targetOrder":policy::agent_ids(),"available":s.facts["available"],"isGitRepo":workspace::git_common_dir(&s.root)?.is_some(),"now":now,"routingState":routing,"cwd":cwd,"workspaceKey":key});
    let eval = observation::evaluate_route(&request, &facts);
    require(eval["decision"] == "auto_safe", DENIED)?;
    let session = text(&request["sessionId"]).trim();
    let session = if session.is_empty() {
        format!(
            "workspace:{key}:{}",
            eval["caller_host"].as_str().unwrap_or("cli")
        )
    } else {
        session.into()
    };
    let limit = eval["session_budget"]["limit"].as_u64().ok_or(CORRUPT)?;
    let slot = policy_store::reserve_session_slot(&s.home, &session, limit, now)?;
    require(slot["ok"] == true, DENIED)?;
    let choice = &eval["recommended"];
    let mut send = json!({"to":choice["target"],"prompt":q["prompt"],"model":choice["model"],"effort":choice["effort"],"cwd":cwd});
    if eval["auto_safe_isolation"] == "readonly"
        || text(&eval["required_isolation"]).contains("readonly")
    {
        send["readonly"] = true.into();
    }
    if eval["auto_safe_isolation"] == "worktree" {
        send["worktree"] = q["worktree"]
            .as_str()
            .filter(|v| !v.trim().is_empty())
            .map_or(true.into(), Value::from);
    }
    let result = dispatch_send(s, &send, id).and_then(|p| launch(s, p, start));
    if result
        .as_ref()
        .is_err_and(|e| e.effect == EffectState::NotApplied)
    {
        policy_store::release_reservation(&s.home, &session, now)?;
    }
    result
}
