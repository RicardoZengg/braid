//! Family-bound worktrees and staged flow controls. A checkpoint claim, not an HTTP
//! request or a PID, authorizes attachment of a new native supervisor.
use super::{
    Control, Reply, digest, dispatch::spawn_worker, fail, home, order, text, timestamp, trajectory,
};
use braid_core::{
    dispatch,
    flow::{
        checkpoint::{Control as Transition, Store},
        staged::Definition,
    },
    lifecycle, lock,
    process::{IdentityCheckResult, ProcessIdentity},
    reader::{state, workspace::Workspace},
    store::jobs,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

mod fingerprint;
mod worktree;
pub(super) use fingerprint::live;

type Error = (u16, Value);

fn stale() -> Error {
    (
        409,
        json!({"ok":false,"reason":"stale_snapshot","error":"Flow execution changed."}),
    )
}

fn transition_error(reason: &str) -> Error {
    match reason {
        "unknown_flow" => fail(404, "Flow job not found."),
        "already_running" => (
            409,
            json!({"ok":false,"running":true,"error":"Flow is currently running; cancel it before rerunning."}),
        ),
        "not_waiting_or_ambiguous" | "verify_gate_blocked" => (
            409,
            json!({"ok":false,"reason":"approval_changed","error":reason}),
        ),
        "stale_evidence"
        | "stale_claim"
        | "stale_worker"
        | "ambiguous_flow"
        | "staged_flow_conflict" => stale(),
        "children_running" | "lock_failed" => fail(409, reason),
        _ => fail(400, reason),
    }
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn worker_state(job: &Value) -> &'static str {
    let Some(pid) = job["pid"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
        return "unknown";
    };
    match ProcessIdentity::probe(pid) {
        Ok(None) => "exited",
        Ok(Some(actual)) => {
            match serde_json::from_value::<ProcessIdentity>(job["worker_identity"].clone())
                .map(|old| old.compare(&actual))
            {
                Ok(IdentityCheckResult::Matched) => "matched",
                Ok(IdentityCheckResult::Reused) => "reused",
                _ => "unknown",
            }
        }
        Err(_) => "unknown",
    }
}

fn directories(root: &Path, dir: &Path) -> Result<Vec<PathBuf>, Error> {
    let family = Workspace::open(&home(), root, None)
        .and_then(|w| w.resolve_family_trajectories())
        .map_err(|_| stale())?;
    let mut dirs = vec![dir.to_owned()];
    for entry in family {
        if entry.trajectory_dir != dir {
            dirs.push(entry.trajectory_dir);
        }
    }
    if dirs.iter().any(|d| {
        d.parent() != Some(home().join("trajectories").as_path())
            || d.parent().is_some_and(Path::is_symlink)
            || d.is_symlink()
            || d.join("state.json").is_symlink()
            || d.join("jobs").is_symlink()
    }) {
        return Err(stale());
    }
    Ok(dirs)
}

fn frozen(dir: &Path, job: &Value, launch: bool) -> Result<Definition, Error> {
    let id = text(&job["id"]);
    let path = dir.join("jobs").join(format!("{id}.spec.json"));
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        || path != Path::new(text(&job["spec_file"]))
        || !path.is_file()
        || path.is_symlink()
    {
        return Err(fail(400, "invalid_spec_path"));
    }
    let bytes = fs::read(path).map_err(|_| fail(400, "Cannot read stored flow specification."))?;
    let (spec, keys) = order::Order::parse(&bytes).map_err(|_| fail(400, "invalid_flow_spec"))?;
    if spec["id"] != id || spec["target"] != "flow" {
        return Err(stale());
    }
    // The runtime's dynamic flow path transfers ownership to Node. Do not enter it here.
    if launch {
        let ext = Path::new(text(&spec["flow_file"]))
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "json" | "yaml" | "yml") {
            return Err(fail(
                400,
                "A native staged workflow requires a JSON or YAML flow file.",
            ));
        }
    }
    // Schema and pool order participate in the checkpoint definition hash.
    let raw = serde_json::to_string(&order::Wire(
        &spec["workflow_definition"],
        &keys,
        "workflow_definition",
    ))
    .map_err(|_| stale())?;
    Definition::parse(&raw).map_err(transition_error)
}

fn checkpoint<'a>(
    dirs: &'a [PathBuf],
    job: &'a Value,
    def: &'a Definition,
    verify: bool,
) -> Result<Store<'a>, Error> {
    let id = text(&job["id"]);
    let mut store = Store::new(&dirs[0], id, def).map_err(transition_error)?;
    let mut jobs = Vec::new();
    for dir in dirs {
        store.add_worktree(dir.clone()).map_err(transition_error)?;
        if verify {
            let mut state = state::load_state(dir).map_err(|_| stale())?;
            jobs.append(state["jobs"].as_array_mut().ok_or_else(stale)?);
        }
    }
    if verify {
        store.live = live(&jobs, id);
    }
    Ok(store)
}

pub(super) fn approval(dir: &Path, root: &Path, job: &Value) -> Value {
    if job["target"] != "flow" || !job["workflow"].is_object() {
        return Value::Null;
    }
    let evidence = || {
        let dirs = directories(root, dir).ok()?;
        let def = frozen(dir, job, false).ok()?;
        let store = checkpoint(&dirs, job, &def, true).ok()?;
        let mut snapshot = store.view().ok()?;
        jobs::same_worker(&snapshot["job"], job).then(|| snapshot["evidence"].take())
    };
    evidence().unwrap_or_default()
}

fn attach(store: &Store<'_>, root: &Path, claim: &Value, log: &Path) -> Result<u32, Error> {
    let id = text(&claim["job"]["id"]);
    let mut child = spawn_worker("_flow_worker", id, root, log)
        .map_err(|_| fail(400, "Failed to start native flow supervisor."))?;
    let pid = child.id();
    let attached = ProcessIdentity::probe(pid)
        .ok()
        .flatten()
        .ok_or_else(stale)
        .and_then(|identity| {
            store
                .attach(claim, pid, &json!(identity))
                .map_err(transition_error)
        });
    if let Err(e) = attached {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}

// Core's shared reducer labels approvals "cli". Only relabel the exact checkpoint we approved.
fn record_ui_approval(dir: &Path, job: &Value, key: &str) -> Result<(), Error> {
    let _guard =
        lock::acquire_lock(&lock::state_lock_path(dir), Default::default()).map_err(|_| stale())?;
    let path = dir.join("state.json");
    let (mut state, order) =
        order::Order::parse(&fs::read(&path).map_err(|_| stale())?).map_err(|_| stale())?;
    let current = state["jobs"]
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|j| **j == *job))
        .ok_or_else(stale)?;
    let stage = current["workflow"]["stages"]
        .as_array_mut()
        .and_then(|stages| {
            stages
                .iter_mut()
                .find(|s| s["key"] == key && s["approved_via"] == "cli")
        })
        .ok_or_else(stale)?;
    stage["approved_via"] = "ui".into();
    let bytes = serde_json::to_vec_pretty(&order::Wire(&state, &order, "")).map_err(|_| stale())?;
    lock::write_atomic(&path, &bytes).map_err(|_| fail(500, "Cannot record approval source."))
}

fn cancel(dirs: &[PathBuf], job: &Value, revoke: Option<(&Store<'_>, &Value)>) -> Reply {
    let all: Vec<_> = dirs.iter().map(PathBuf::as_path).collect();
    let id = text(&job["id"]);
    let running = job["status"] == "running";
    let paused = job["status"] == "attention" && job["workflow"]["phase"] == "waiting_approval";
    let mut expected = job.clone();
    // A live supervisor must lose its generation before any descendant can be canceled.
    if let Some((store, snapshot)) = revoke {
        let result = store
            .control(snapshot, Transition::Cancel)
            .map_err(transition_error)?;
        let revoked = &result["job"];
        lifecycle::cancel_job_tree(&all, revoked, Duration::ZERO).map_err(|_| stale())?;
        expected = jobs::publish_result(
            &dirs[0],
            revoked,
            &jobs::Report {
                status: "canceled",
                reason: Some("canceled"),
                body: &format!("Workflow {id} canceled by user.\n"),
                finished_at: text(&revoked["cancel_requested_at"]),
                ..Default::default()
            },
        )
        .map_err(|_| stale())?;
    }
    let receipt = lifecycle::cancel_job_tree(
        &all,
        &expected,
        Duration::from_millis(lifecycle::CANCEL_GRACE_MS),
    )
    .map_err(|_| stale())?;
    if !receipt.ok {
        return Err(fail(
            400,
            format!("Workflow {id} cancellation unconfirmed."),
        ));
    }
    let mut out = json!({"ok":true,"flow_id":id,"status":"canceled","was_running":running,"execution_seq":receipt.job["workflow"]["execution_seq"]});
    if !paused && !running {
        out["already_terminal"] = true.into();
        out["status"] = job["status"].clone();
    }
    Ok(out)
}

pub(super) fn execute(ctx: &Control) -> Reply {
    match ctx.action.as_str() {
        "worktree:list" | "worktree:cleanup" | "worktree:preflight" => {
            return worktree::execute(ctx);
        }
        "flow:approve" | "flow:rerun" | "flow:cancel" => {}
        _ => return Err(fail(400, "Unknown workflow action.")),
    }
    let job = ctx.expected.as_ref().ok_or_else(stale)?;
    let id = ctx.id();
    if job["target"] != "flow" || !job["workflow"].is_object() {
        return Err(fail(
            400,
            format!("Job \"{id}\" is not a staged checkpointed workflow."),
        ));
    }
    let root = &ctx.workspace;
    let dir = trajectory(root);
    let dirs = directories(root, &dir)?;
    let facts = json!({"host":"agy","sessionId":ctx.session,"global":ctx.session.is_none()});
    let mut scope =
        dispatch::Scope::new(&home(), root, &timestamp(), facts).map_err(|_| stale())?;
    scope.entry = dispatch::Entry::Control;
    let selection = dispatch::recovery_selection(&scope, id).map_err(|_| stale())?;
    let p = &ctx.payload;
    if job["id"] != id
        || ctx.pinned.as_ref().is_some_and(|d| d != &dir)
        || ["trajectoryId", "executionId", "recoveryRevision"]
            .iter()
            .any(|k| p[*k] != selection[*k])
    {
        return Err(stale());
    }
    let canceling = ctx.action == "flow:cancel";
    if canceling
        && (job["status"] != "running"
            || job["pid"].is_null()
            || job["workflow"]["phase"] == "canceled")
    {
        return cancel(&dirs, job, None);
    }
    let approve = ctx.action == "flow:approve";
    let from = ["fromStage", "from_stage", "stage"]
        .into_iter()
        .find_map(|k| p[k].as_str())
        .unwrap_or_default()
        .trim();
    if !canceling && !approve && from.is_empty() {
        return Err(fail(400, "Missing fromStage."));
    }
    let worker = worker_state(job);
    if ctx.action == "flow:rerun"
        && state::inspect_job(job, &json!({"state":worker})).map_err(|_| stale())?["status"]
            == "running"
    {
        return Err(transition_error("already_running"));
    }
    let def = frozen(&dir, job, !canceling)?;
    let mut store = checkpoint(&dirs, job, &def, approve)?;
    let snapshot = store.view().map_err(transition_error)?;
    // Compare the same normalized representation as authorizeRecovery; the store then
    // checks this snapshot's version (including child evidence) under state.lock.
    let raw = json!({"jobs":[snapshot["job"]]});
    let current = state::decode_state(raw.to_string().as_bytes()).map_err(|_| stale())?;
    if current["jobs"][0] != *job {
        return Err(stale());
    }
    if canceling {
        return cancel(&dirs, job, Some((&store, &snapshot)));
    }
    let key = text(&p["stageKey"]).trim();
    let mut out = json!({"ok":true,"flow_id":id,"status":"running"});
    let action = if approve {
        let approvals = &snapshot["evidence"]["approvals"];
        let revision = digest::hash(approvals.to_string().as_bytes());
        if p["approvalRevision"].as_str() != Some(&revision[..16])
            || !list(approvals)
                .iter()
                .any(|a| a["waiting_stage"]["key"] == key && a["verify_gate_blocked"].is_null())
        {
            return Err(transition_error("not_waiting_or_ambiguous"));
        }
        out["stage_key"] = key.into();
        out["approved_stage"] = key.into();
        out["approved"] = true.into();
        out["already_approved"] = false.into();
        Transition::Resume(Some(key))
    } else {
        Transition::Rerun(from)
    };
    let log = dir.join("jobs").join(format!("{id}.log"));
    if log.is_symlink() || log != Path::new(text(&job["log_file"])) {
        return Err(fail(400, "invalid_log_path"));
    }
    if job["status"] == "running" && matches!(worker, "exited" | "reused") {
        store.exited = Some(job.clone());
    }
    let claim = match store.control(&snapshot, action) {
        Ok(claim) => claim,
        Err("already_running") if approve && worker == "matched" => {
            let updated = store
                .control(&snapshot, Transition::Approve(key))
                .map_err(transition_error)?;
            record_ui_approval(&dir, &updated, key)?;
            out["already_running"] = true.into();
            return Ok(out);
        }
        Err(e) => return Err(transition_error(e)),
    };
    let start = if approve {
        record_ui_approval(&dir, &claim["job"], key)
    } else {
        Ok(())
    };
    let pid = start
        .and_then(|_| attach(&store, root, &claim, &log))
        .inspect_err(|_| {
            let _ = store.release(&claim);
        })?;
    out["pid"] = pid.into();
    if !approve {
        out["from_stage"] = from.into();
        out["execution_seq"] = claim["execution_seq"].clone();
        out["reset_stages"] = claim["reset_stages"].clone();
        out["preserved_stages"] = def
            .stages()
            .iter()
            .map(|s| &s["key"])
            .filter(|k| !list(&claim["reset_stages"]).contains(k))
            .cloned()
            .collect::<Vec<_>>()
            .into();
    }
    Ok(out)
}
